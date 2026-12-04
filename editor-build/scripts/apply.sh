#!/usr/bin/env bash
# Apply upstream's patch series and then ours to a pristine code-server
# checkout from fetch.sh. Ours are copied to patches/agent-hub/ and appended
# to upstream's series, so it is one stack: `quilt pop`/`push`/`refresh` work
# across both, the same way upstream works on its own patches.
#
# Uses quilt with --fuzz=0 when it is installed, otherwise `git apply` in
# series order (upstream's Windows build does the same; git apply never
# fuzzes). Set EDITOR_BUILD_APPLY=git to force git apply. Either way a patch
# that does not apply exactly fails the script. Then check-source fails if the
# patched tree still has UI our patches remove (scripts/removed.mjs).
#
#   editor-build/scripts/apply.sh <code-server-dir>
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
src="$(cd "${1:?usage: apply.sh <code-server-dir>}" && pwd)"

node "$here/editor-build.mjs" validate
node "$here/editor-build.mjs" stage "$src"

cd "$src"
mode="${EDITOR_BUILD_APPLY:-}"
if [ -z "$mode" ]; then
  if command -v quilt >/dev/null 2>&1; then mode=quilt; else mode=git; fi
fi

case "$mode" in
  quilt)
    QUILT_PATCHES=patches quilt --quiltrc=- push -a --fuzz=0
    ;;
  git)
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      case "$line" in '' | '#'*) continue ;; esac
      patch="${line%% *}"
      echo "applying $patch"
      git apply --whitespace=nowarn "patches/$patch"
    done < patches/series
    ;;
  *)
    echo "editor-build: EDITOR_BUILD_APPLY must be quilt or git, got '$mode'" >&2
    exit 2
    ;;
esac

rejects="$(find . -path ./node_modules -prune -o -name '*.rej' -print | head -5)"
if [ -n "$rejects" ]; then
  echo "editor-build: rejected hunks left behind:" >&2
  echo "$rejects" >&2
  exit 1
fi
echo "applied upstream's series and $(grep -c '^agent-hub/' patches/series) Agent Hub patch(es) with $mode"
node "$here/editor-build.mjs" check-source "$src"
