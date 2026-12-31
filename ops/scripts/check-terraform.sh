#!/usr/bin/env bash
# Finalize check: init, validate and `terraform test` on ops/terraform with the
# Terraform version the release applies prod with, so a config that version
# rejects fails here and not in the release. Mocked providers: no account, no
# credentials, no state.
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
workflow="$repo/.github/workflows/release-all.yml"

version="$(sed -nE "s/^ *terraform_version: *[\"']?([0-9]+\.[0-9]+\.[0-9]+)[\"']? *$/\1/p" "$workflow")"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "check-terraform: expected one exact terraform_version in $workflow, got '${version}'" >&2
  exit 1
fi
if [ "${1:-}" = --print-version ]; then
  echo "$version"
  exit 0
fi

case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "check-terraform: unsupported machine $(uname -m)" >&2; exit 1 ;;
esac

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

zip="terraform_${version}_linux_${arch}.zip"
base="https://releases.hashicorp.com/terraform/${version}"
curl -sSfL --retry 3 "$base/$zip" -o "$work/$zip"
curl -sSfL --retry 3 "$base/terraform_${version}_SHA256SUMS" -o "$work/sums"
(cd "$work" && grep " ${zip}\$" sums | sha256sum -c -)
mkdir "$work/bin"
if command -v unzip >/dev/null 2>&1; then
  unzip -q "$work/$zip" -d "$work/bin"
else
  python3 -I -m zipfile -e "$work/$zip" "$work/bin"
  chmod +x "$work/bin/terraform"
fi

# A copy, so neither .terraform/ nor a developer's own state is touched.
mkdir "$work/config"
(cd "$repo/ops/terraform" && tar --exclude=.terraform --exclude='*.tfstate*' -cf - .) | tar -xf - -C "$work/config"
cd "$work/config"

export TF_IN_AUTOMATION=1 TF_REGISTRY_CLIENT_TIMEOUT=60
"$work/bin/terraform" version
"$work/bin/terraform" init -backend=false -input=false -lockfile=readonly -no-color
"$work/bin/terraform" validate -no-color
"$work/bin/terraform" test -no-color
