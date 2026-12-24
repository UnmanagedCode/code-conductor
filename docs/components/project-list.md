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
| One worktree's count failed | that worktree's `mergeStatus` null, the others measured |
| `CONVENTIONS.md` unreadable, a directory, or a symlink to nothing | `selection: {error}` alone |
| The project does not resolve, its transport died, the shell failed, the output was cut short or passed `GIT_OUTPUT_LIMIT_BYTES` | `systemUnreachable` with the reason; `isGitRepo` absent, never `false` |
| The deadline passed | `{missed: reason}` instead of facts: nothing was established |

- **Shared classification.** `noAnswerRefusal` and `ownershipRefusal` in `src/worktrees.ts` decide what a result means for `runGit` and for the probe alike.
- **The pool.** At most `PROBE_POOL_SIZE` probes run at once, over all projects, systems and callers, first come first served. A slot covers exactly one `exec` and is released however that ends; resolving the project, connecting its system and store reads happen before it is taken, so nothing holding a slot waits for another.
- **The deadline.** `PROBE_DEADLINE_MS` is the probe's `timeoutMs`, which kills the shell and the git under it on the target (only the shell, on a provider without `processGroupSignal`). A command that reports nothing at all gives its slot back after `EXEC_TIMEOUT_SLACK_MS` more. `measureWithinDeadline(p)` bounds the caller's whole wait, queueing and connecting included, by the same deadline, gives the probe up with it, and states a miss as `systemUnreachable`.
- **Never rejects.** Whatever one project does becomes its own row.
- **`listedWorktrees(p, facts)`** reads the worktree registrations from the store at the time of the request and adds each one's measured divergence. A registration is hidden only when it was measured and git did not list it; one the facts do not know is listed with a null `mergeStatus`. A registration is identified by name and creation time.

`_setProbeLimitsForTest({deadlineMs, slackMs})` shortens the deadline. Tests: `tests/project-facts.test.mjs`.

## `src/projectsCache.ts`

a short-lived (`PRODUCTION_TTL_MS`) cache of each project's facts for `GET /api/projects`. Concurrent reads share one measurement (`getOrCompute`).

- **Key.** `projectCacheKey(systemId, name)`: names are globally unique, but the facts are measured on a system, so an entry must not outlive the project's move to another one.
- **`invalidate(name)`** drops one project's entry, whatever its system, and a measurement already running for it is not stored. `src/wsHub.ts` calls it for each project a `projectsChanged` signal names, and nothing else does. An instance starting or ending invalidates nothing: the facts hold nothing derived from the instance list.

## `src/projectsChanged.ts`

the signal that cc changed the project list. `markProjectsChanged(project?)` is called once a change has landed, naming the project whose measured facts no longer hold; `onProjectsChanged(fn)` hands every signal's set of names to `fn`. `src/wsHub.ts` subscribes: it invalidates the named projects, then sends one `projects` frame.

| Marked by | Names a project |
|---|---|
| `writeProjectRecord` (`src/projectRegistry.ts`) | only when the write carries a `location`; a workspace is not a measured fact |
| `updateWorkspaces` (`src/projectRegistry.ts`) | no |
| `removeProjectStoreDir` (`src/projectLifecycle.ts`), the `CONVENTIONS.md` writer (`src/projectClaudeMd.ts`) | yes |
| `writeMeta`, `dropWorktreeStoreEntry` (`src/worktrees.ts`) | yes |
| `mergeWorktreeIntoParent` | yes, once the merge landed and the worktree was fast-forwarded, ahead of the post-merge hook |
| `syncWorktree` | yes, once the fast-forward or rebase landed |
| `removeWorktree` | yes, also when git reports the removal failed but no longer lists the worktree |
| `pullPastGeneratedConventions` (`src/conventionsCheckout.ts`: Plugin Library update, self-update) | yes, when HEAD or its upstream moved, a refused pull included |
| `updateSystem` when the provider command changed, `addSystem` (`src/appSettings.ts`) | every project on that system |

- **Lost answers count as changes.** A merge, sync or worktree removal whose git command never answered (`isSystemRefusal`) may have landed, so it is marked.
- **No change, no signal.** A refusal, a no-op, and a git command that answered it moved nothing (a refused merge, a conflicting rebase that was rolled back) mark nothing. `removeSystem` needs no mark: it is refused while a project names the system.
- **`projectsOperation(fn)`** scopes an operation of several changes through `AsyncLocalStorage`: the outermost one signals once when it ends, on a return or a throw, with every name marked in it, if anything was marked. A nested one joins it. A write it starts must be awaited within it, since a detached write's mark is lost. `removeAllWorktreesForProject` and `repairWorktreesAfterProjectMove` run inside their callers' operations, and the `DELETE /api/projects/:name` cascade in `src/routes/projects.ts` is one of its own. `createProject`'s holds its signal until `git init` and the seed files are done.
- The boot seed `ensureSelfProjectWorkspace` runs unscoped before `listenWithRetry` (`server.ts`), so its signals reach no client.

Tests: `tests/projects-changed.test.mjs` (frames and the next read, per surface), `tests/projects-operation.test.mjs` (the scope rules and the names).
