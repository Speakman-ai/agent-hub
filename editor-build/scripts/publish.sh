#!/usr/bin/env bash
# Upload files to the revision's prefix in the release bucket without ever
# replacing an object: each PUT carries If-None-Match: *, so S3 refuses it
# when the key exists. Needs AWS credentials in the environment.
#
#   editor-build/scripts/publish.sh <file>...
#
# Bucket and region: AGENT_HUB_RELEASE_BUCKET (required, no default) and
# AGENT_HUB_RELEASE_REGION (default us-east-2).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
eval "$(node "$here/editor-build.mjs" env)"
bucket="${AGENT_HUB_RELEASE_BUCKET:-}"
[ -n "$bucket" ] || { echo "editor-build: AGENT_HUB_RELEASE_BUCKET is not set. Set it to the release bucket name (in CI, the AGENT_HUB_RELEASE_BUCKET GitHub Variable)." >&2; exit 2; }
region="${AGENT_HUB_RELEASE_REGION:-us-east-2}"
[ "$#" -gt 0 ] || { echo "usage: publish.sh <file>..." >&2; exit 2; }

errfile="$(mktemp)"
trap 'rm -f "$errfile"' EXIT
for f in "$@"; do
  key="$RELEASE_PREFIX$(basename "$f")"
  case "$f" in
    *.tar.gz) type=application/gzip ;;
    *.json) type=application/json ;;
    *) type=text/plain ;;
  esac
  if ! aws s3api put-object --region "$region" --bucket "$bucket" --key "$key" \
    --body "$f" --content-type "$type" --if-none-match '*' >/dev/null 2>"$errfile"; then
    if grep -q PreconditionFailed "$errfile"; then
      echo "editor-build: s3://$bucket/$key already exists. Published revisions are immutable; bump 'revision' in editor-build/upstream.json." >&2
    else
      cat "$errfile" >&2
    fi
    exit 1
  fi
  echo "uploaded s3://$bucket/$key"
done
