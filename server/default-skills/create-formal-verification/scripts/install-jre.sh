#!/usr/bin/env bash
# Fallback for hosts with no Java: download a pinned, sha256-checked Temurin
# JRE and print its JAVA_HOME. Prefer the system JRE (the Agent Hub Finalize
# runner image ships one); this exists for older runner images and bare hosts.
#
#   export JAVA_HOME="$(bash install-jre.sh [dest-dir])"
#
# Default dest: ${FORMAL_CACHE_DIR:-.cache/formal}/jre. Reuses an existing
# install. Linux x64 only; anything else exits 2 with install instructions.
set -euo pipefail

JRE_URL='https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jre_x64_linux_hotspot_21.0.13.1_2.tar.gz'
JRE_SHA256='18f44fab9065217f3ba61d0eef8a7b5f3c3713aa7293001b0d4ac10ede3850f0'

dest="${1:-${FORMAL_CACHE_DIR:-.cache/formal}/jre}"

if [[ -x "$dest/bin/java" ]]; then
  # Absolute, so JAVA_HOME still resolves from another working directory.
  (cd "$dest" && pwd)
  exit 0
fi
if [[ "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ]]; then
  echo "install-jre.sh: only Linux x64 is pinned here; install a Java 11+ JRE (Temurin 21 from adoptium.net) and set JAVA_HOME." >&2
  exit 2
fi
command -v curl >/dev/null || { echo "install-jre.sh: curl is required" >&2; exit 2; }

echo "warning: no Java on this host; downloading Temurin JRE 21.0.13.1+2" >&2
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -sSfL "$JRE_URL" -o "$tmp/jre.tar.gz"
if ! echo "$JRE_SHA256  $tmp/jre.tar.gz" | sha256sum -c - >/dev/null 2>&1; then
  echo "install-jre.sh: JRE checksum mismatch; refusing to use it" >&2
  exit 2
fi
mkdir -p "$dest"
tar -xzf "$tmp/jre.tar.gz" -C "$dest" --strip-components=1
(cd "$dest" && pwd)
