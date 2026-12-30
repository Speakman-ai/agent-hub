#!/usr/bin/env bash
# Keeps Caddy's configuration the one the Hub wants. The Hub holds each request open
# until it has a new one, so a change arrives at once and nothing connects to this
# machine. While the Hub is away Caddy goes on with what it has.
#
# If-None-Match names the version that is loaded, which is also how the Hub learns
# that it was applied. Caddy loads all of a configuration or none of it; one it
# refuses is reported.
set -uo pipefail
# shellcheck source=/dev/null
. "${EDGE_ENV_FILE:-/etc/agent-hub-edge/env}"

SOCKET="${EDGE_SOCKET:-/run/agent-hub-edge/admin.sock}"
RETRY="${EDGE_RETRY_SECONDS:-5}"
umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# In a file, so that it is not in the process list.
token="${EDGE_TOKEN:-$(aws secretsmanager get-secret-value --region "$EDGE_REGION" \
  --secret-id "$EDGE_TOKEN_SECRET" --query SecretString --output text)}"
[ -n "$token" ] || exit 1
printf 'Authorization: Bearer %s\n' "$token" > "$WORK/auth"
unset token

hub() { curl -sS --connect-timeout 10 --max-time 60 -H @"$WORK/auth" "$@"; }

loaded=''
while :; do
  code="$(hub -o "$WORK/config" -D "$WORK/headers" -w '%{http_code}' \
    -H "If-None-Match: \"$loaded\"" "$EDGE_HUB_URL/api/production-edge/config")" || code=000
  case "$code" in
    304) continue ;;
    200) ;;
    *)
      echo "the Hub answered $code" >&2
      sleep "$RETRY"
      continue
      ;;
  esac
  version="$(tr -d '\r' < "$WORK/headers" | sed -n 's/^[Ee][Tt][Aa][Gg]: *"\([0-9a-f]*\)"$/\1/p' | tail -1)"
  if [ -z "$version" ]; then
    echo "the Hub sent a configuration without a version" >&2
    sleep "$RETRY"
    continue
  fi
  result="$(curl -sS --max-time 60 --unix-socket "$SOCKET" -o "$WORK/answer" -w '%{http_code}' \
    -H 'Content-Type: application/json' --data-binary @"$WORK/config" \
    http://localhost/load 2>"$WORK/problem")" || result=000
  if [ "$result" = 200 ]; then
    loaded="$version"
    echo "loaded $version"
    continue
  fi
  # Caddy is not up yet, which says nothing about the configuration.
  if [ "$result" = 000 ]; then
    echo "Caddy cannot be reached: $(cat "$WORK/problem")" >&2
    sleep "$RETRY"
    continue
  fi
  echo "Caddy did not load $version: $(head -c 2000 "$WORK/answer")" >&2
  jq -n --arg version "$version" --rawfile error "$WORK/answer" \
    '{version: $version, error: $error[0:2000]}' |
    hub -o /dev/null -H 'Content-Type: application/json' --data-binary @- \
      "$EDGE_HUB_URL/api/production-edge/refused" || true
  rm -f "$WORK/answer"
  sleep "${EDGE_REFUSED_SECONDS:-30}"
done
