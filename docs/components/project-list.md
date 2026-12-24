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

short-TTL (default `PRODUCTION_TTL_MS` in `src/projectsCache.ts`) cache of per-project git facts with in-flight coalescing, to cut the `GET /api/projects` fan-out load. `getOrCompute()`/`invalidate()`/`invalidateAll()`, plus `projectCacheKey(systemId, name)` — the key is `<systemId>:<name>` and the composer is exported so key and invalidation cannot drift. The system is not there to disambiguate (names are globally unique): the FACTS are measured on that system, and an entry keyed on the name alone would survive a placement change and be served as facts about the machine the project left. `invalidateAll()` runs on a `projectsChanged` signal (a project, workspace or worktree record write), not on instance spawn or exit: the cached facts hold nothing derived from the instance list. `invalidate()` correspondingly takes the PROJECT NAME and clears every key for it — its callers are mutations that know which project changed and not which system it is on, and a placement change is itself a reason to invalidate.

## `src/projectsChanged.ts`

the `projects` hint's source for cc's own records. The write primitives (`writeProjectRecord`, `updateWorkspaces` and `removeProjectStoreDir` in `src/projects.ts`; `writeMeta` and `dropWorktreeStoreEntry` in `src/worktrees.ts`; the `CONVENTIONS.md` writer in `src/projectClaudeMd.ts`) call `markProjectsChanged()` once their write lands. `projectsOperation(fn)` scopes an operation of several writes through `AsyncLocalStorage`: the outermost one signals once when it ends, on a return or a throw, if any write landed, and a nested one joins it; a write it starts must be awaited within it, since a detached write's mark is lost. Every call path that makes more than one write after the server listens runs inside one (`grep projectsOperation(`): `removeAllWorktreesForProject` and `repairWorktreesAfterProjectMove` are collapsed by their callers' operations, and the `DELETE /api/projects/:name` cascade in `src/routes/projects.ts` is one of its own. The boot seed `ensureSelfProjectWorkspace` runs unscoped before `listenWithRetry` (`server.ts`), so its signals reach no client; `createProject`'s scope also holds its signal until `git init` and the seed files are done. `src/wsHub.ts` subscribes with `onProjectsChanged`. Tests: `tests/projects-changed.test.mjs` (frames per surface, counted through a same-socket probe), `tests/projects-operation.test.mjs` (the scope rules).
