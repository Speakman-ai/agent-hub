#!/usr/bin/env bash
# Copy the formal-verification scripts into a repo so its CI can run them
# without Agent Hub, and gitignore the TLC cache.
#
#   bash vendor.sh <repo-root> [dest, default scripts/formal]
#
# Overwrites the vendored copies (they are tooling, not hand-edited) and
# prints the files it wrote. Exit 2 on bad arguments.
set -euo pipefail

root="${1:-}"
dest="${2:-scripts/formal}"
if [[ -z "$root" || ! -d "$root" ]]; then
  echo "Usage: vendor.sh <repo-root> [dest]" >&2
  exit 2
fi
case "$dest" in /* | *..*)
  echo "vendor.sh: dest must be a path inside the repo, got $dest" >&2
  exit 2
  ;;
esac

src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$root/$dest"
for f in formal-lib.mjs verify-formal.mjs fetch-tla2tools.mjs print-trace.mjs install-jre.sh; do
  cp "$src/$f" "$root/$dest/$f"
  echo "$dest/$f"
done

gi="$root/.gitignore"
if ! grep -qxF '.cache/formal/' "$gi" 2>/dev/null; then
  [[ -s "$gi" && -n "$(tail -c1 "$gi")" ]] && echo >>"$gi"
  echo '.cache/formal/' >>"$gi"
  echo ".gitignore (+ .cache/formal/)"
fi
