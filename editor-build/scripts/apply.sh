#!/usr/bin/env bash
# Apply upstream's patch series and then ours to a pristine code-server
# checkout from fetch.sh. Ours are copied to patches/agent-hub/ and appended
# to upstream's series, so it is one stack: `quilt pop`/`push`/`refresh` work
# across both, the same way upstream works on its own patches.
#
# EDITOR_BUILD_APPLY picks the tool: quilt (Linux and macOS CI) or git (git
# apply in series order, as upstream's Windows build does; it never fuzzes).
# Unset, quilt is used when installed. Either way:
#   - quilt needs GNU patch; on macOS that is Homebrew's gpatch, put first on
#     PATH as `patch`. BSD patch is refused.
#   - nothing can wait for input: stdin is /dev/null, quilt's pager is off,
#     patch runs with --batch, and each command has a time limit.
#   - a patch that does not apply exactly (zero fuzz) fails the script, and
#     every reject file is listed.
# Then check-source fails if the patched tree still has UI our patches remove
# (scripts/removed.mjs).
#
#   editor-build/scripts/apply.sh <code-server-dir>
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=tools.sh
. "$here/tools.sh"
src="$(cd "${1:?usage: apply.sh <code-server-dir>}" && pwd)"

mode="${EDITOR_BUILD_APPLY:-}"
if [ -z "$mode" ]; then
  if command -v quilt >/dev/null 2>&1; then mode=quilt; else mode=git; fi
fi

# Requirements, checked before anything changes.
eb_require node
case "$mode" in
  quilt)
    eb_require quilt
    eb_select_gnu_patch
    ;;
  git) eb_require git ;;
  *) eb_die "EDITOR_BUILD_APPLY must be quilt or git, got '$mode'" ;;
esac
eb_select_timeout
trap 'rm -rf "${EB_SHIM_DIR:-}"' EXIT

echo "apply: platform $(eb_platform), mode $mode"
eb_report_tool node node --version
case "$mode" in
  quilt)
    eb_report_tool quilt quilt --version
    eb_report_tool patch patch --version
    ;;
  git) eb_report_tool git git --version ;;
esac
echo "tool: time limit = $EB_TIMEOUT_BIN ($EB_TIMEOUT_KIND)"

node "$here/editor-build.mjs" validate
node "$here/editor-build.mjs" stage "$src"

fail_with_rejects() {
  local rejects
  rejects="$(eb_rejects "$src")"
  if [ -n "$rejects" ]; then
    echo "editor-build: $1; rejected hunks in:" >&2
    echo "$rejects" >&2
  else
    echo "editor-build: $1" >&2
  fi
  exit 1
}

cd "$src"
case "$mode" in
  quilt)
    # `--fuzz 0` as two words: Homebrew's quilt is built --without-getopt, and
    # its compat getopt drops the 0 from `--fuzz=0` ("0" is false in Perl),
    # which sends `quilt push` into an endless option loop.
    eb_bounded 600 "quilt push" \
      env -u QUILTRC -u QUILT_PUSH_ARGS QUILT_PATCHES=patches QUILT_PAGER= QUILT_PATCH_OPTS=--batch \
      quilt --quiltrc=- push -a --fuzz 0 --leave-rejects ||
      fail_with_rejects "quilt push failed"
    ;;
  git)
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      case "$line" in '' | '#'*) continue ;; esac
      patch="${line%% *}"
      echo "applying $patch"
      eb_bounded 120 "git apply $patch" \
        env GIT_TERMINAL_PROMPT=0 git apply --reject --whitespace=nowarn "patches/$patch" ||
        fail_with_rejects "git apply failed on $patch"
    done < patches/series
    ;;
esac

if [ -n "$(eb_rejects "$src")" ]; then
  fail_with_rejects "the series applied but left reject files"
fi
echo "applied upstream's series and $(grep -c '^agent-hub/' patches/series) Agent Hub patch(es) with $mode"
node "$here/editor-build.mjs" check-source "$src"
