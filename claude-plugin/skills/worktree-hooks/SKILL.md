---
name: worktree-hooks
description: "Use when writing, debugging or placing a cc worktree hook (a `.code-conductor/*.sh` lifecycle script), or reading a hook report on a worktree create, merge or delete result."
---

# cc worktree hooks

## Events

| Event | Script | Runs when | cwd | Extra vars |
|---|---|---|---|---|
| create | `post-worktree-create.sh` | after cc creates a worktree (spawn with a worktree, `create_worktree`), before any session starts in it | the new worktree | — |
| merge | `post-worktree-merge.sh` | after a merge into the parent has landed; never for a refused merge | the merge target: the project root, or the feature checkout when a task merges into its base | `CC_PRE_MERGE_SHA`, `CC_POST_MERGE_SHA`; on cc's machine also `CC_SERVER_NODE`; when the target is the running cc server's own checkout, `CC_SERVER_BOOT_SHA` (the commit it booted from) or else `CC_SERVER_BOOT_UNKNOWN` (why it can't vouch for one) |
| delete | `pre-worktree-delete.sh` | before cc removes a worktree's directory (web/REST delete, `delete_worktree`, project-delete cascade), after every other refusal has passed; never for a refused worktree delete (project delete: see Reading the result) | the worktree being deleted | — |

- One script per event (`WORKTREE_HOOKS`): to combine recipes, put them in that one file.
- The merge hook is read from the target **after** the merge, so a branch that edits the in-tree hook runs its own version on landing.
- Merge hooks run one at a time per project, and the merge response waits for the hook.

## How it runs

- cc runs `env CC_…=… bash <script>` on the project's system, with that system's PATH. The shebang and exec bit are ignored, and cc never chmods the script.
- Every hook gets `CC_WORKTREE_PATH`, `CC_PROJECT_NAME`, `CC_BRANCH`, `CC_BASE_BRANCH` and `CC_PARENT_PATH`: the checkout the worktree was branched from and merges into (for a merge hook, the target).
- What a merge brought in: `git diff --name-only "$CC_PRE_MERGE_SHA" "$CC_POST_MERGE_SHA"`.
- `CC_SERVER_NODE` is the node binary running cc: use `"${CC_SERVER_NODE:-node}"` so the hook also runs without cc.
- To test a create hook by hand, run the same argv from the worktree:
  ```sh
  env CC_WORKTREE_PATH="$PWD" CC_PROJECT_NAME=<project> CC_BRANCH=<branch> CC_BASE_BRANCH=<base> CC_PARENT_PATH=<parent checkout> bash <script>
  ```
  For a merge hook, run it from the target with `CC_WORKTREE_PATH=<merged worktree>` and add `CC_PRE_MERGE_SHA=<sha> CC_POST_MERGE_SHA=<sha>`. A delete hook takes the create argv, from the worktree being deleted.

## Reading the result

Reported as `postWorktreeCreate` (spawn and `create_worktree` results), `postWorktreeMerge` (successful `merge_worktree` and REST merge results) and `preWorktreeDelete` (`delete_worktree` and REST delete results, success or `PRE_DELETE_HOOK_FAILED` refusal), one shape: `{ ran, source?, exitCode, durationMs, output, truncated?, timedOut?, descendantsMaySurvive?, skipped?, error? }`.

| You see | It means |
|---|---|
| `ran: false`, no `skipped` and no `error` | no script found in either location (see Placement) |
| `skipped: 'disabled'` | the event's kill switch is set: `ORCH_DISABLE_POST_WORKTREE_HOOK=1` (create), `ORCH_DISABLE_POST_WORKTREE_MERGE_HOOK=1` (merge); the delete hook has none |
| `skipped: 'NO_CHECKOUT'` | delete only: the worktree's directory was already gone, so nothing ran and the delete went ahead |
| `skipped: 'STORE_HOOK_LOCAL_ONLY'` | a store hook on a project that lives on a remote system: move it in-tree |
| `source` | `'in-tree'` or `'store'`: which location was resolved (also set on a `STORE_HOOK_LOCAL_ONLY` skip, where nothing ran) |
| `timedOut: true`, `exitCode: null` | killed at the timeout: 120 s default (`WORKTREE_HOOK_TIMEOUT_MS`), raised per event by `ORCH_POST_WORKTREE_TIMEOUT_MS` / `ORCH_POST_WORKTREE_MERGE_TIMEOUT_MS` / `ORCH_PRE_WORKTREE_DELETE_TIMEOUT_MS` on the cc server |
| `descendantsMaySurvive: true` | only `bash` was killed; what it started (an install) may still be running |
| `error: true` | the script could not be started, or resolving it threw; `output` holds the message |
| `truncated: true` | `output` is the tail only (`HOOK_OUTPUT_CAP`, 16 KB) |

- A create or merge hook never fails its operation: the worktree stays created and the merge stays landed (`ok: true`) whatever the hook reports.
- A delete hook that fails (non-zero exit, timeout, could not start or be looked up, a store hook on a remote-system project) refuses the delete `PRE_DELETE_HOOK_FAILED` with the worktree, branch and registration untouched; `force` does not skip it. The only way past is to fix or remove the script where cc reads it (Placement). It re-runs on every retry, a refused project delete may already have run it for some worktrees, and a delete that fails after it leaves its work done, so make it idempotent.
- Read the create result in the response that created the worktree: `create_worktree`'s `postWorktreeCreate`, or `spawn_instance({createWorktree:true})`'s `worktree.postWorktreeCreate`. `list_sessions` / `describe_session` don't show it. It is `null` on a spawn into an existing worktree and on a resume.
- The merge result is only returned to the caller, never stored.
- The web UI's spawn dialog (`SpawnDialog.tsx`) shows a create result whenever a hook was found (it ran, was skipped, or errored), with `output` expandable and expanded on failure; it stays silent only when no hook exists. The merge toast's failure warning quotes only the last lines of `output`. **Print the line that matters last.**
- **Never print secrets**: a create hook's `output` is also served in the web UI's session list (`GET /api/instances`).
- A merge waits for its hook inside the server's HTTP request timeout (300 s, Node's default `requestTimeout`): a merge timeout raised past it drops the merge response while the merge has still landed.

## Placement: in-repo vs out-of-repo

cc takes the first script it finds, in this order:
1. in-tree: `<parent checkout>/.code-conductor/<script>`, read from the parent's disk, so it need not be committed;
2. store: `$CC_PROJECTS_ROOT/.code-conductor/projects/<project>/<script>`.

| | A: tracked in-tree | B: untracked in-tree, excluded | C: cc's store |
|---|---|---|---|
| Shared with other clones | yes | no | no |
| Versioned, and a branch can change it | yes | no | no |
| Remote-system projects | runs | runs | skipped `STORE_HOOK_LOCAL_ONLY` |
| Derived worktrees (`baseWorktree`) | runs: read from the base's checkout, which has it | runs when the create hook links `.code-conductor` from the parent (adopt's seed does); otherwise **does not run**: the base's checkout has no copy | runs |
| Must not dirty the merge target | committed | needs the exclude line, or every merge into the root is refused `PARENT_DIRTY` (no override) | outside the tree |

`adopt_project` seeds a placement-B create hook in a git target that has no create hook in-tree or in the store.

Use A when the hook is part of the project, C for setup specific to this machine, and B only for a one-machine hook on a remote-system project. The samples below take `SRC` (the script to install) and `HOOK` (its script name); run A and B from the project root (the main checkout).

```bash place-tracked
mkdir -p .code-conductor
cp "$SRC" ".code-conductor/$HOOK"
git add ".code-conductor/$HOOK"
git commit -q -m "Add the $HOOK worktree hook"
```

```bash place-untracked
mkdir -p .code-conductor
cp "$SRC" ".code-conductor/$HOOK"
EXCLUDE="$(git rev-parse --git-path info/exclude)"
mkdir -p "$(dirname "$EXCLUDE")"
if ! grep -qxF '/.code-conductor/' "$EXCLUDE" 2>/dev/null; then
  if [ -s "$EXCLUDE" ] && [ -n "$(tail -c1 "$EXCLUDE")" ]; then echo >> "$EXCLUDE"; fi
  echo '/.code-conductor/' >> "$EXCLUDE"
fi
```

`.code-conductor` is a real directory, so its pattern may end in `/`; a symlink's may not (recipe 2).

```bash place-store
DEST="$CC_PROJECTS_ROOT/.code-conductor/projects/$PROJECT"
mkdir -p "$DEST"
cp "$SRC" "$DEST/$HOOK"
```

## Recipes

### 1. Create: link dependencies from the parent

- **When:** installs are slow or unreliable, and worktrees can share the parent's dependency versions.
- **Costs:**
  - On Windows `node_modules` becomes a junction, so recipe 5 is required as the delete hook (recipe 2).
  - A worktree has no dependencies of its own: a branch that changes `package.json` runs against the parent's `node_modules` until the change reaches a checkout recipe 4 reinstalls in (the main checkout; a task landing in a feature checkout is not enough).
  - `npm install` inside the worktree writes through the link into the parent's tree. Build and run there with the project's scripts, never `npm install`.
- Link it from the sample below with `node_modules` in `LINKS`.

### 2. Create: link other untracked or ignored files

For `.env`, local config, or an out-of-tree directory. The sample handles the exclude:
- `git rev-parse --git-path info/exclude` is the **common** git dir's file even from a worktree, so one entry covers the main checkout and every worktree.
- The entry is `/<name>` with **no trailing slash**: git sees a symlink as a file, and `<name>/` does not match it. A project whose `.gitignore` has only `node_modules/` sees the linked `node_modules` as untracked.
- An `@`-import inside a symlinked memory file (`CLAUDE.local.md`) resolves next to the link's target, and a headless session drops an import resolving outside the worktree: link the memory file straight to the content it imports.
- An unignored link makes the worktree dirty: `merge_worktree` refuses `WORKTREE_DIRTY` (override `allowDirty`), and so does `delete_worktree` (override `force`).
- On Windows (Git Bash) `ln -s` silently copies without Developer Mode, so the sample makes a directory a junction (`mklink /J`) and a file a hard link (`mklink /H`); `mklink` reports a failure on stdout, which the sample prints before exiting 1. An editor that saves by replacing a hard-linked file breaks the link.
- Each link it creates is recorded, one path per line, in `$(git rev-parse --git-dir)/cc-linked-paths`: private to the worktree, never tracked, gone with it. Recipe 5 reads that record.
- **On Windows a worktree delete follows a junction and wipes the parent's copy: whenever this recipe runs on Windows, recipe 5 is required as the delete hook.**

```bash create-link-from-parent
# post-worktree-create.sh: link untracked files from the parent checkout.
set -e
PARENT="${CC_PARENT_PATH:?}"
LINKS="node_modules .env"
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) WINDOWS=1 ;; *) WINDOWS= ;; esac
RECORD="$(git rev-parse --git-dir)/cc-linked-paths"
record() { grep -qxF -- "$1" "$RECORD" 2>/dev/null || echo "$1" >> "$RECORD"; }
EXCLUDE="$(git rev-parse --git-path info/exclude)"
mkdir -p "$(dirname "$EXCLUDE")"
for name in $LINKS; do
  if ! grep -qxF "/$name" "$EXCLUDE" 2>/dev/null; then
    if [ -s "$EXCLUDE" ] && [ -n "$(tail -c1 "$EXCLUDE")" ]; then echo >> "$EXCLUDE"; fi
    echo "/$name" >> "$EXCLUDE"
  fi
  if [ -e "$name" ] || [ -L "$name" ]; then
    echo "[post-worktree-create] $name: already present, left alone"
  elif [ ! -e "$PARENT/$name" ]; then
    echo "[post-worktree-create] WARNING: $PARENT/$name not found, not linked" >&2
  elif [ -n "$WINDOWS" ]; then
    if [ -d "$PARENT/$name" ]; then flag=//J how="junction to"; else flag=//H how="hard-linked from"; fi
    if ! out="$(cmd //c mklink "$flag" "$name" "$(cygpath -w "$PARENT/$name")" 2>&1)"; then
      echo "[post-worktree-create] $name: mklink failed: $out" >&2
      exit 1
    fi
    record "$name"
    echo "[post-worktree-create] $name: $how $PARENT"
  else
    ln -s "$PARENT/$name" "$name"
    record "$name"
    echo "[post-worktree-create] $name: linked from $PARENT"
  fi
done
```

- Safe to re-run: existing entries and links (dangling ones included) are left alone.
- A missing source warns and continues; the hook still exits 0.

### 3. Merge: delegate the decision to a program in the repo

- Keep the tracked `.sh` a shim: `exec "${CC_SERVER_NODE:-node}" <tracked program> "${CC_PRE_MERGE_SHA:?}" "${CC_POST_MERGE_SHA:?}"`.
- The program diffs `PRE..POST`, does nothing when the target is a linked worktree (`git rev-parse --git-dir` ≠ `--git-common-dir`) or nothing relevant changed, otherwise chooses between applying now and preparing for the next start. It writes only ignored paths and prints one line naming the action and why.
- The logic is then versioned and unit-testable, and a branch's new logic runs on its own landing.
- cc's own merge hook has this shape. The boot vars are set only when the merge target is the running server's own checkout, and cc's decision is `decideWebPostMerge`.

### 4. Merge: reinstall dependencies when they changed

Pairs with recipe 1: with linked `node_modules`, the install in the main checkout refreshes every worktree.

```bash merge-install-deps
# post-worktree-merge.sh: reinstall dependencies when the merge changed them.
set -e
dirs=$(git rev-parse --path-format=absolute --git-dir --git-common-dir)
if [ "$(echo "$dirs" | sed -n 1p)" != "$(echo "$dirs" | sed -n 2p)" ]; then
  echo "[post-worktree-merge] deps: linked worktree, skipped"; exit 0
fi
if git diff --quiet "${CC_PRE_MERGE_SHA:?}" "${CC_POST_MERGE_SHA:?}" -- package.json package-lock.json; then
  echo "[post-worktree-merge] deps: unchanged"; exit 0
fi
npm ci
echo "[post-worktree-merge] deps: reinstalled"
```

- **`npm ci`, not `npm install`.** `npm install` may rewrite `package-lock.json`, which dirties the target, and the next merge is refused `PARENT_DIRTY` with no override. `npm ci` never writes `package.json` or the lockfile, and fails instead when they disagree.
- `npm ci` deletes `node_modules` first, so linked worktrees have no dependencies until it finishes.
- A merge into a feature worktree skips: its dependencies are the root's, refreshed when the feature lands there.
- The merge response, and every merge queued behind it, waits for the install. Check it fits the timeout (Reading the result); after `timedOut` with `descendantsMaySurvive`, the install may still be running.
- Write only ignored paths. For another package manager, swap in its frozen-lockfile install and its manifest and lockfile names.

### 5. Delete: detach links before removal

- **Required on Windows when recipe 2 made junctions:** a worktree delete follows a junction and wipes the parent's copy. Elsewhere it is optional: `git worktree remove` deletes a symlink without following it.
- Detaches exactly the paths recipe 2 recorded, so the two cannot drift: it has no list of its own.
- Removes a recorded path only if it is still a link; one that is now a real file or directory is left for the delete. A hard-linked file needs nothing: deleting it leaves the parent's copy.
- With no record (recipe 2 never linked anything) it exits 0. If `git rev-parse --git-dir` fails, the record cannot be found even if it and the links still exist: the hook exits 1 and the delete is refused, so detach the links by hand.

```bash delete-unlink-links
# pre-worktree-delete.sh: remove the links the create hook recorded.
set -e
GITDIR="$(git rev-parse --git-dir)" || { echo "[pre-worktree-delete] no git dir, so no record of links: detach them by hand" >&2; exit 1; }
RECORD="$GITDIR/cc-linked-paths"
if [ ! -f "$RECORD" ]; then echo "[pre-worktree-delete] no links recorded"; exit 0; fi
while IFS= read -r name || [ -n "$name" ]; do
  [ -n "$name" ] || continue
  if [ -L "$name" ]; then
    rm -- "$name"
    echo "[pre-worktree-delete] $name: link removed"
  else
    echo "[pre-worktree-delete] $name: not a link, left alone"
  fi
done < "$RECORD"
```
