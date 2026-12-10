#!/bin/sh
# Runs as root at image build time, after packages.txt, in byte-wise lexical
# order with the other *.sh here; the cwd is this directory, so sibling files
# are usable. Exported: CC_USER, CC_UID, CC_GID and CC_USER_HOME (the account's
# passwd home). HOME stays root's, and the container's runtime $HOME is
# CC_HOME_DIR on the projects bind, not CC_USER_HOME — write system-wide paths
# (/etc, /usr/local, /opt) for what sessions should see.
set -eu

# System-wide git default for every session in the container.
git config --system init.defaultBranch main

# A directory the container account owns.
install -d -o "$CC_UID" -g "$CC_GID" /opt/cc-tools
