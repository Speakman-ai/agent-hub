#!/usr/bin/env bash
# Finalize check: when a change touches editor-build/, fetch the pinned
# code-server and apply upstream's series plus ours. Apply only, no build.
#
# Runs when `git diff <base>` touches editor-build/, where base is
# FINALIZE_BASE_SHA or else the merge base with origin/main. With no base it
# runs. EDITOR_BUILD_CHECK_ALL=1 forces it.
#
# The pristine checkout is kept under /finalize-cache/editor-build/ (restored
# by the job's cache entry) and copied before patching, so it stays clean.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
cd "$repo"

if [ "${EDITOR_BUILD_CHECK_ALL:-}" != 1 ]; then
  base="${FINALIZE_BASE_SHA:-}"
  if [ -z "$base" ]; then
    base="$(git merge-base HEAD origin/main 2>/dev/null || true)"
  fi
  if [ -n "$base" ] && [ "$base" != unresolved ] && git cat-file -e "$base^{commit}" 2>/dev/null; then
    changed="$( { git diff --name-only "$base" -- editor-build; git ls-files --others --exclude-standard -- editor-build; } | head -1)"
    if [ -z "$changed" ]; then
      echo "editor-build: no change under editor-build/ since ${base:0:12}; skipping the apply check"
      exit 0
    fi
    echo "editor-build: editor-build/ changed since ${base:0:12}"
    inputs_changed=0
    if [ -n "$(git diff --name-only "$base" -- editor-build/upstream.json editor-build/patches)" ] ||
      [ -n "$(git ls-files --others --exclude-standard -- editor-build/upstream.json editor-build/patches)" ]; then
      inputs_changed=1
    fi
    base_pin=-
    if git cat-file -e "$base:editor-build/upstream.json" 2>/dev/null; then
      base_pin="$(mktemp)"
      git show "$base:editor-build/upstream.json" > "$base_pin"
    fi
    node "$here/editor-build.mjs" check-bump "$base_pin" "$inputs_changed"
  else
    echo "editor-build: could not resolve a diff base; running the apply check"
  fi
fi

node "$here/editor-build.mjs" validate
eval "$(node "$here/editor-build.mjs" env)"

cache_root=/finalize-cache
if [ ! -d "$cache_root" ] || [ ! -w "$cache_root" ]; then
  cache_root="${TMPDIR:-/tmp}"
fi
pristine="$cache_root/editor-build/src-$UPSTREAM_COMMIT"
mkdir -p "$(dirname "$pristine")"
"$here/fetch.sh" "$pristine"

work="$(mktemp -d "${TMPDIR:-/tmp}/editor-build-apply.XXXXXX")"
trap 'rm -rf "$work"' EXIT
cp -a "$pristine/." "$work/"
"$here/apply.sh" "$work"
