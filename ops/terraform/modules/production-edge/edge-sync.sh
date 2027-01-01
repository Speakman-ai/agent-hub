#!/usr/bin/env bash
# Keeps Caddy's configuration the one the Hub wants. The Hub holds each request open
# until it has a new one, so a change arrives at once and nothing connects to this
# machine. While the Hub is away Caddy goes on with what it has.
#
# If-None-Match names the version Caddy runs, which is also how the Hub learns that it
# was applied. It is read from Caddy each time and never remembered: a load that nobody
# waits for any more still takes effect, and a Caddy that was started again may have an
# older configuration. Empty means that Caddy does not say, and then the Hub takes no
# change for done. Caddy loads all of a configuration or none of it; one it refuses is
# reported.
set -uo pipefail
# shellcheck source=/dev/null
. "${EDGE_ENV_FILE:-/etc/agent-hub-edge/env}"

SOCKET="${EDGE_SOCKET:-/run/agent-hub-edge/admin.sock}"
RETRY="${EDGE_RETRY_SECONDS:-5}"
SLOW="${EDGE_SLOW_LOAD_SECONDS:-60}"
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

# What the image can do beside the basics. Caddy refuses a configuration with a part it
# has not, so the Hub has to know.
features() {
  local can
  can="$(docker image inspect -f '{{index .Config.Labels "agent-hub.edge.features"}}' \
    "${EDGE_IMAGE:-}" 2>/dev/null)" || can=unknown
  echo "${can:-none}"
}

ask() { hub -H "If-None-Match: \"$1\"" -H "X-Agent-Hub-Edge-Features: $(features)" "$EDGE_HUB_URL/api/production-edge/config" "${@:2}"; }

# The Hub writes the version into the configuration as its `@id`. Caddy answers this only
# when no load is under way.
running() {
  curl -sSf --max-time 10 --unix-socket "$SOCKET" http://localhost/config/ 2>/dev/null |
    jq -r '."@id" // empty' 2>/dev/null | grep -xE '[0-9a-f]+'
}

# Prints the status, or 000 without an answer. There is no time limit: Caddy finishes a
# load whether or not anyone waits, so giving up would leave one behind that takes effect
# later, unseen. When Caddy ends, the connection does too.
load() {
  while sleep "$SLOW"; do
    echo "Caddy is still loading $version" >&2
    ask '' -o /dev/null || true
  done >/dev/null &
  local teller=$! status
  status="$(curl -sS --unix-socket "$SOCKET" -o "$WORK/answer" -w '%{http_code}' \
    -H 'Content-Type: application/json' --data-binary @"$WORK/config" \
    http://localhost/load 2>"$WORK/problem")" || status=000
  kill "$teller"
  wait "$teller" 2>/dev/null
  echo "$status"
}

while :; do
  code="$(ask "$(running)" -o "$WORK/config" -D "$WORK/headers" -w '%{http_code}')" || code=000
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
  result="$(load)"
  if [ "$result" = 200 ]; then
    if [ "$(running)" = "$version" ]; then
      echo "loaded $version"
    else
      echo "Caddy took $version and does not say that it runs it" >&2
      sleep "$RETRY"
    fi
    continue
  fi
  # Caddy is not up, or ended meanwhile, which says nothing about the configuration.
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
