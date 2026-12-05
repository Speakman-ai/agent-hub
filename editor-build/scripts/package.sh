#!/usr/bin/env bash
# Package the release/ directory that `KEEP_MODULES=1 pnpm run release` left in
# a code-server checkout into our tarball, add NOTICE-AGENT-HUB, and write its
# checksum record.
#
#   editor-build/scripts/package.sh <code-server-dir> <target> <out-dir>
#
# Writes <out-dir>/<name>.tar.gz, <name>.tar.gz.sha256 and <target>.json.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=tools.sh
. "$here/tools.sh"
eb_require node tar
src="$(cd "${1:?usage: package.sh <code-server-dir> <target> <out-dir>}" && pwd)"
target="${2:?target required}"
mkdir -p "${3:?out-dir required}"
out="$(cd "$3" && pwd)"

name="$(node "$here/editor-build.mjs" artifact-name "$target")"
top="${name%.tar.gz}"
release="$src/release"

case "$target" in windows-*) node_bin=lib/node.exe ;; *) node_bin=lib/node ;; esac
for f in LICENSE ThirdPartyNotices.txt "$node_bin" lib/vscode/package.json out/node/entry.js package.json; do
  if [ ! -e "$release/$f" ]; then
    echo "editor-build: $release/$f is missing; run KEEP_MODULES=1 pnpm run release first" >&2
    exit 1
  fi
done

node "$here/editor-build.mjs" notice "$release/NOTICE-AGENT-HUB"

cd "$src"
if tar --version 2>/dev/null | head -1 | grep -q GNU; then
  # --force-local: GNU tar would read a C:/ path as a remote host.
  tar --force-local -czf "$out/$name" --owner=0 --group=0 --transform "s|^release|$top|" release
elif [[ "$target" == windows-* ]]; then
  # Windows' own bsdtar has no -s; upstream packages with Git Bash's GNU tar.
  echo "editor-build: expected GNU tar on Windows, got $(tar --version | head -1)" >&2
  exit 1
else
  # bsdtar (macOS) renames with -s instead of --transform.
  tar -czf "$out/$name" --uid 0 --gid 0 -s "|^release|$top|" release
fi

# record prints "<sha256>  <name>", the format sha256sum -c reads.
node "$here/editor-build.mjs" record "$target" "$out/$name" "$out/$target.json" > "$out/$name.sha256"
ls -l "$out/$name"
