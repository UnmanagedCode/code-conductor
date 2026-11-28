# post-worktree-create hook seeded by code-conductor's adopt_project: carries the
# local-only convention wiring into a new worktree. Runs as `bash <this>` with
# cwd = the new worktree and CC_PARENT_PATH = the checkout it was cut from.
# Always exits 0; the last stdout line is the summary.
set -e
PARENT="${CC_PARENT_PATH:?}"

# Keep the three names out of git, in the shared info/exclude.
EXCLUDE="$(git rev-parse --git-path info/exclude 2>/dev/null || true)"
if [ -n "$EXCLUDE" ]; then
  mkdir -p "$(dirname "$EXCLUDE")"
  touch "$EXCLUDE"
  for entry in /CONVENTIONS.md /CLAUDE.local.md /.code-conductor; do
    if ! grep -qxF "$entry" "$EXCLUDE"; then
      [ -s "$EXCLUDE" ] && [ -n "$(tail -c1 "$EXCLUDE")" ] && printf '\n' >> "$EXCLUDE"
      printf '%s\n' "$entry" >> "$EXCLUDE"
    fi
  done
fi

# One hop through a symlink, so a worktree derived from another worktree links
# straight to the root's files instead of building a chain.
src() { if [ -L "$1" ]; then readlink "$1"; else printf '%s' "$1"; fi; }

linked=""
kept=""
link() {
  if [ -e "$1" ] || [ -L "$1" ]; then kept="$kept $1"; return 0; fi
  if [ ! -e "$2" ]; then echo "cc conventions: $2 does not exist; $1 not linked" >&2; return 0; fi
  if ln -s "$2" "$1"; then linked="$linked $1"; else echo "cc conventions: could not link $1" >&2; fi
}

# CLAUDE.local.md points straight at the content: an @-import inside a symlinked
# file resolves next to the link's target, which headless sessions drop.
link CLAUDE.local.md "$(src "$PARENT/CONVENTIONS.md")"
link CONVENTIONS.md "$(src "$PARENT/CONVENTIONS.md")"
link .code-conductor "$(src "$PARENT/.code-conductor")"

echo "[post-worktree-create] cc conventions: linked${linked:- none}; left alone:${kept:- none}"
exit 0
