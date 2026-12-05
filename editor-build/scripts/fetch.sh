#!/usr/bin/env bash
# Check out the pinned code-server commit and its lib/vscode submodule into
# <dir>. Fails if the pinned tag no longer resolves to the pinned commit. A
# <dir> already holding a clean checkout of that commit is reused.
#
#   editor-build/scripts/fetch.sh <dir>
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=tools.sh
. "$here/tools.sh"
eb_require git node
eb_select_timeout
# A credential prompt would wait forever on a runner; fail instead.
export GIT_TERMINAL_PROMPT=0
dest="${1:?usage: fetch.sh <dir>}"
eval "$(node "$here/editor-build.mjs" env)"

node "$here/editor-build.mjs" verify-tag

is_pristine() {
  [ -d "$1/.git" ] || return 1
  [ "$(git -C "$1" rev-parse HEAD 2>/dev/null)" = "$UPSTREAM_COMMIT" ] || return 1
  [ -e "$1/lib/vscode/.git" ] || return 1
  [ -z "$(git -C "$1" status --porcelain --ignore-submodules=none 2>/dev/null)" ] || return 1
  [ -z "$(git -C "$1/lib/vscode" status --porcelain 2>/dev/null)" ] || return 1
}

if is_pristine "$dest"; then
  echo "reusing clean checkout of $UPSTREAM_COMMIT in $dest"
  exit 0
fi

rm -rf "$dest"
mkdir -p "$dest"
git -C "$dest" init -q
# Windows checkouts must keep LF: the series file and the build's shell
# scripts break with CRLF.
git -C "$dest" config core.autocrlf false
git -C "$dest" remote add origin "https://github.com/$UPSTREAM_REPOSITORY.git"
eb_bounded 900 "git fetch $UPSTREAM_COMMIT" \
  git -C "$dest" -c protocol.version=2 fetch -q --depth 1 origin "$UPSTREAM_COMMIT"
git -C "$dest" -c advice.detachedHead=false checkout -q --detach FETCH_HEAD
head="$(git -C "$dest" rev-parse HEAD)"
if [ "$head" != "$UPSTREAM_COMMIT" ]; then
  echo "editor-build: fetched $head, expected $UPSTREAM_COMMIT" >&2
  exit 1
fi
eb_bounded 1200 "git submodule update lib/vscode" \
  git -C "$dest" -c protocol.version=2 -c core.autocrlf=false submodule update -q --init --depth 1 lib/vscode
echo "checked out $UPSTREAM_REPOSITORY $UPSTREAM_TAG ($UPSTREAM_COMMIT) with lib/vscode $(git -C "$dest/lib/vscode" rev-parse HEAD)"
