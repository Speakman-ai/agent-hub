#!/usr/bin/env bash
#
# Copy an image from one ECR Public registry to another without rebuilding it,
# so both registries serve the same manifest digest under the same tags.
#
# Used two ways during a registry move (docs/deployment/ecr-registry-cutover.md):
#   - by CI, after each push, when the ECR_MIRROR_REGISTRY Variable is set
#     (dual publish), with --source pointing at the digest it just pushed;
#   - by a person, once, to seed tags that were published before dual publish
#     started (the release tag the Hub and the fleet run today, `main`).
#
# Usage:
#   ops/scripts/ecr-public-copy-images.sh \
#     --from public.ecr.aws/<old-alias> --to public.ecr.aws/<new-alias> \
#     --repo agent-hub --source v2.31.296 [--tag v2.31.296 ...] [--dry-run]
#
#   --from / --to  registry bases (public.ecr.aws/<alias>), no repo or tag
#   --repo         repository name, the same in both registries
#   --source       tag or sha256:<digest> to copy from --from
#   --tag          destination tag; repeat for several. Defaults to --source
#                  when --source is a tag.
#   --dry-run      print the copy command and stop
#
# Auth: pulls from --from are public. Pushes to --to need `docker login
# public.ecr.aws` with a token for the account that owns --to:
#   aws ecr-public get-login-password --region us-east-1 \
#     | docker login --username AWS --password-stdin public.ecr.aws
#
# Requires docker with buildx. Exit codes: 0 copied and verified, 1 copy or
# verification failed, 2 usage error.

set -euo pipefail

usage() {
  sed -n '2,32p' "$0" >&2
  exit 2
}

FROM=""
TO=""
REPO=""
SOURCE=""
TAGS=()
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from) FROM="${2:-}"; shift 2 ;;
    --to) TO="${2:-}"; shift 2 ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --source) SOURCE="${2:-}"; shift 2 ;;
    --tag) TAGS+=("${2:-}"); shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

FROM="${FROM%/}"
TO="${TO%/}"
REGISTRY_RE='^[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9._-]+)+$'
REPO_RE='^[a-z0-9]+([._/-][a-z0-9]+)*$'
TAG_RE='^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
DIGEST_RE='^sha256:[a-f0-9]{64}$'

for pair in "--from:$FROM" "--to:$TO"; do
  if [[ ! "${pair#*:}" =~ $REGISTRY_RE ]]; then
    echo "error: ${pair%%:*} must be a registry base like public.ecr.aws/<alias> (got: ${pair#*:})" >&2
    exit 2
  fi
done
if [[ "$FROM" == "$TO" ]]; then
  echo "error: --from and --to are the same registry ($FROM)" >&2
  exit 2
fi
if [[ ! "$REPO" =~ $REPO_RE ]]; then
  echo "error: --repo must be a repository name (got: $REPO)" >&2
  exit 2
fi
if [[ "$SOURCE" =~ $DIGEST_RE ]]; then
  SRC_REF="$FROM/$REPO@$SOURCE"
elif [[ "$SOURCE" =~ $TAG_RE ]]; then
  SRC_REF="$FROM/$REPO:$SOURCE"
  [[ ${#TAGS[@]} -eq 0 ]] && TAGS=("$SOURCE")
else
  echo "error: --source must be a tag or sha256:<digest> (got: $SOURCE)" >&2
  exit 2
fi
if [[ ${#TAGS[@]} -eq 0 ]]; then
  echo "error: --tag is required when --source is a digest" >&2
  exit 2
fi
for t in "${TAGS[@]}"; do
  if [[ ! "$t" =~ $TAG_RE ]]; then
    echo "error: invalid --tag: $t" >&2
    exit 2
  fi
done

# --prefer-index=false makes a single-source create a carbon copy. The default
# (true) wraps a single-platform manifest in a new index, whose digest differs
# from the source and would fail the check below.
CREATE=(docker buildx imagetools create --prefer-index=false)
for t in "${TAGS[@]}"; do
  CREATE+=(--tag "$TO/$REPO:$t")
done
CREATE+=("$SRC_REF")

if [[ "$DRY_RUN" == 1 ]]; then
  printf '%q ' "${CREATE[@]}"
  echo
  exit 0
fi

# Top-level manifest (or index) digest the registry serves for a ref.
manifest_digest() {
  local desc digest
  desc="$(docker buildx imagetools inspect --format '{{json .Manifest}}' "$1")" || return 1
  digest="$(printf '%s' "$desc" | grep -oE '"digest": *"sha256:[a-f0-9]{64}"' | head -1 | grep -oE 'sha256:[a-f0-9]{64}')"
  [[ -n "$digest" ]] || return 1
  printf '%s\n' "$digest"
}

SRC_DIGEST="$(manifest_digest "$SRC_REF")" || {
  echo "error: cannot read $SRC_REF" >&2
  exit 1
}
echo "copy $SRC_REF ($SRC_DIGEST) -> $TO/$REPO:{$(IFS=,; echo "${TAGS[*]}")}"
"${CREATE[@]}"

for t in "${TAGS[@]}"; do
  DST_DIGEST="$(manifest_digest "$TO/$REPO:$t")" || {
    echo "error: cannot read back $TO/$REPO:$t" >&2
    exit 1
  }
  if [[ "$DST_DIGEST" != "$SRC_DIGEST" ]]; then
    echo "error: $TO/$REPO:$t is $DST_DIGEST, expected $SRC_DIGEST" >&2
    exit 1
  fi
  echo "ok $TO/$REPO:$t $DST_DIGEST"
done
