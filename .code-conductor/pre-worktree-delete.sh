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
