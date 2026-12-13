#!/usr/bin/env bash
# scripts/relay.sh — hub channel relay to project agents.
#
# Only a hub channel session (the user's hub assistant) may call these. Results
# come back to the channel that started the session as a "## Relay update"
# turn, and only that channel can send it follow-ups.
#
# Subcommands:
#   start <projectId> <agentId> <prompt|-> [--name <title>]
#                                     start a read-only consult session, no tap needed
#   send <sessionId> <message|->      follow up on a session relayed from your channels
#
# Build sessions (manual/review/push/merge) are not started here: they need
# the person to tap Start on an `agenthub:forward` card.

set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_common.sh
source "$DIR/_common.sh"

cmd="${1:-help}"
shift || true

case "$cmd" in
  start)
    project="${1:-}"; agent="${2:-}"; prompt="${3:-}"
    [[ -n "$project" && -n "$agent" && -n "$prompt" ]] \
      || usage_die "usage: relay.sh start <projectId> <agentId> <prompt|-> [--name <title>]"
    shift 3
    name=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --name) name="${2:-}"; shift 2 || usage_die "--name needs a value" ;;
        *) usage_die "unknown option: $1" ;;
      esac
    done
    if [[ "$prompt" == "-" ]]; then prompt="$(cat)"; fi
    payload="$(AH_PROJECT="$project" AH_AGENT="$agent" AH_PROMPT="$prompt" AH_NAME="$name" python3 -c '
import json, os
body = {"projectId": os.environ["AH_PROJECT"], "agentId": os.environ["AH_AGENT"], "prompt": os.environ["AH_PROMPT"]}
if os.environ.get("AH_NAME"):
    body["name"] = os.environ["AH_NAME"]
print(json.dumps(body))')"
    hub_api POST "/api/me/relay/sessions" -d "$payload"
    ;;
  send)
    sid="${1:-}"; body="${2:-}"
    [[ -n "$sid" && -n "$body" ]] || usage_die "usage: relay.sh send <sessionId> <message|->"
    if [[ "$body" == "-" ]]; then body="$(cat)"; fi
    payload="$(AH_BODY="$body" python3 -c 'import json, os; print(json.dumps({"content": os.environ["AH_BODY"]}))')"
    hub_api POST "/api/me/relay/sessions/$sid/messages" -d "$payload"
    ;;
  help|-h|--help|'')
    cat <<USAGE
usage: relay.sh <subcommand> [args]
  start <projectId> <agentId> <prompt|-> [--name <title>]
  send <sessionId> <message|->
USAGE
    ;;
  *)
    usage_die "unknown subcommand: $cmd (try relay.sh help)"
    ;;
esac
