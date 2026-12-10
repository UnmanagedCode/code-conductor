#!/bin/sh
# Applies a host's build-time customization inside the image build. Called
# only by the Dockerfile's build-scripts-1 stage, as root:
#   CC_USER=… CC_UID=… CC_GID=… sh apply-build-scripts.sh DIR
# DIR's packages.txt (one Debian package per line, # comments) is installed
# with apt-get --no-install-recommends; then every DIR/*.sh runs in byte-wise
# lexical order, cwd DIR, with CC_USER, CC_UID, CC_GID and CC_USER_HOME
# exported. The first failure stops the build naming its source. A missing
# DIR is a no-op. The caller clears the apt lists afterwards, so a script can
# still apt-get install.
set -eu

dir=${1:?usage: apply-build-scripts.sh DIR}
[ -d "$dir" ] || exit 0

fatal() {
  echo "FATAL (build-scripts): $*" >&2
  exit 1
}

if [ -f "$dir/packages.txt" ]; then
  pkgs=""
  n=0
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line=$(printf '%s\n' "$line" | tr -d '\r' | sed -e 's/#.*//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    [ -n "$line" ] || continue
    case $line in
      *[[:space:]]*) fatal "packages.txt line $n: one package per line" ;;
    esac
    pkgs="$pkgs $line"
  done < "$dir/packages.txt"
  if [ -n "$pkgs" ]; then
    export DEBIAN_FRONTEND=noninteractive
    rc=0
    set -f
    { apt-get update && apt-get install -y --no-install-recommends $pkgs; } || rc=$?
    set +f
    [ "$rc" -eq 0 ] || fatal "packages.txt: apt-get failed (exit $rc)"
  fi
fi

CC_USER_HOME=$(getent passwd "$CC_USER" | cut -d: -f6)
export CC_USER CC_UID CC_GID CC_USER_HOME

# Sorted under LC_ALL=C so the order is byte order, whatever the locale.
scripts=$(find "$dir" -maxdepth 1 -type f -name '*.sh' | LC_ALL=C sort)
IFS='
'
set -f
for s in $scripts; do
  name=${s##*/}
  echo "build-scripts: running $name"
  chmod +x "$s"
  rc=0
  (cd "$dir" && "./$name") || rc=$?
  [ "$rc" -eq 0 ] || fatal "$name exited $rc"
done
