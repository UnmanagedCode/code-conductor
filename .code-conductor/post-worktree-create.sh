#!/usr/bin/env bash
# Symlink node_modules from the parent repo into this worktree.
# Reason: Termux has flaky DNS that makes `npm install` fail unpredictably;
# reusing the parent's already-installed deps is far more reliable.

set -e

PARENT="${CC_PARENT_PATH:?CC_PARENT_PATH is unset — cc passes it when it runs this hook (src/worktrees.ts)}"

PARENT_NM="${PARENT}/node_modules"

if [ -e node_modules ]; then
    echo "[post-worktree-create] node_modules already exists — skipping symlink."
elif [ ! -d "$PARENT_NM" ]; then
    echo "[post-worktree-create] WARNING: ${PARENT_NM} not found; skipping symlink." >&2
else
    ln -s "$PARENT_NM" node_modules
    echo "[post-worktree-create] Symlinked node_modules from ${PARENT_NM}."
fi

# Keep .wiki out of `git status`. info/exclude lives in the common git dir
# (`--git-path` resolves there from a worktree), so one entry covers the main
# checkout and every worktree. `/.wiki` has no trailing slash so it matches the
# symlink created below as well as the main checkout's directory.
EXCLUDE="$(git rev-parse --git-path info/exclude)"
if ! grep -qxF '/.wiki' "$EXCLUDE" 2>/dev/null; then
    mkdir -p "$(dirname "$EXCLUDE")"
    # Terminate a last line that lacks a newline so the entry isn't glued onto it.
    if [ -s "$EXCLUDE" ] && [ -n "$(tail -c1 "$EXCLUDE")" ]; then echo >> "$EXCLUDE"; fi
    echo '/.wiki' >> "$EXCLUDE"
    echo "[post-worktree-create] Added /.wiki to ${EXCLUDE}."
fi

# Symlink the out-of-tree wiki from the parent repo into this worktree.
PARENT_WIKI="${PARENT}/.wiki"

if [ -e .wiki ] || [ -L .wiki ]; then
    echo "[post-worktree-create] .wiki already exists — skipping symlink."
elif [ ! -d "$PARENT_WIKI" ]; then
    echo "[post-worktree-create] WARNING: ${PARENT_WIKI} not found; skipping .wiki symlink." >&2
else
    ln -s "$PARENT_WIKI" .wiki
    echo "[post-worktree-create] Symlinked .wiki from ${PARENT_WIKI}."
fi

# Link the out-of-tree code atlas (.atlas) from the parent checkout: the
# code-conductor:worktree-hooks skill's create-link-from-parent sample.
( cd "$CC_WORKTREE_PATH" || exit 1
# post-worktree-create.sh: link untracked files from the parent checkout.
set -e
PARENT="${CC_PARENT_PATH:?}"
LINKS=".atlas"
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
)
rc=$?; [ "$rc" -eq 0 ] || exit "$rc"
