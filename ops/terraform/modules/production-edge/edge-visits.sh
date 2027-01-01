#!/usr/bin/env bash
# Brings the counts of the visit counter to the Hub. The counter itself has no network and
# no token. It writes one batch at a time and the next one once this one is gone, so while
# the Hub is away the counts wait on this machine. The Hub counts a batch id once, so one
# whose answer got lost can be sent again.
set -uo pipefail
# shellcheck source=/dev/null
. "${EDGE_ENV_FILE:-/etc/agent-hub-edge/env}"

BATCH="${EDGE_VISITS_DIR:-/var/lib/agent-hub-edge/visits}/batch.json"
EVERY="${EDGE_VISITS_SECONDS:-60}"
umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# In a file, so that it is not in the process list.
token="${EDGE_TOKEN:-$(aws secretsmanager get-secret-value --region "$EDGE_REGION" \
  --secret-id "$EDGE_TOKEN_SECRET" --query SecretString --output text)}"
[ -n "$token" ] || exit 1
printf 'Authorization: Bearer %s\n' "$token" > "$WORK/auth"
unset token

while :; do
  if [ -f "$BATCH" ]; then
    code="$(curl -sS --connect-timeout 10 --max-time 60 -H @"$WORK/auth" \
      -H 'Content-Type: application/json' --data-binary @"$BATCH" \
      -o /dev/null -w '%{http_code}' "$EDGE_HUB_URL/api/production-edge/visits")" || code=000
    case "$code" in
      204) rm -f "$BATCH" ;;
      # It would be refused each time, and hold up everything after it.
      400 | 413)
        echo "the Hub refused a batch of counts with $code, so it is dropped" >&2
        rm -f "$BATCH"
        ;;
      *) echo "the Hub answered $code, so the counts wait" >&2 ;;
    esac
  fi
  sleep "$EVERY"
done
