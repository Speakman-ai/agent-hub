#!/usr/bin/env bash
# scripts/relay.sh — hub channel relay to project agents.
#
# Only a hub channel session (the user's hub assistant) or one of its
# background runs may call these. Results come back to the channel that
# started the session as a "## Relay update" turn, and only that channel can
# send it follow-ups.
#
# Subcommands:
#   background <title> <task|->       offload a task to a background run (channel only)
#   start <projectId> <agentId> <prompt|-> [--name <title>] [--mode consult|manual|review]
#                                     start a project session, no tap needed:
#                                     a read-only consult (default) or a build
#   send <sessionId> <message|->      follow up on a session relayed from your channels
#
# Push and Auto Merge sessions are not started here: they need the person to
# tap Start on an `agenthub:forward` card.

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
      || usage_die "usage: relay.sh start <projectId> <agentId> <prompt|-> [--name <title>] [--mode consult|manual|review]"
    shift 3
    name=""; mode=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --name) name="${2:-}"; shift 2 || usage_die "--name needs a value" ;;
        --mode) mode="${2:-}"; shift 2 || usage_die "--mode needs a value" ;;
        *) usage_die "unknown option: $1" ;;
      esac
    done
    if [[ "$prompt" == "-" ]]; then prompt="$(cat)"; fi
    payload="$(AH_PROJECT="$project" AH_AGENT="$agent" AH_PROMPT="$prompt" AH_NAME="$name" AH_MODE="$mode" python3 -c '
import json, os
body = {"projectId": os.environ["AH_PROJECT"], "agentId": os.environ["AH_AGENT"], "prompt": os.environ["AH_PROMPT"]}
if os.environ.get("AH_NAME"):
    body["name"] = os.environ["AH_NAME"]
if os.environ.get("AH_MODE"):
    body["mode"] = os.environ["AH_MODE"]
print(json.dumps(body))')"
    hub_api POST "/api/me/relay/sessions" -d "$payload"
    ;;
  background)
    title="${1:-}"; task="${2:-}"
    [[ -n "$title" && -n "$task" ]] || usage_die "usage: relay.sh background <title> <task|->"
    if [[ "$task" == "-" ]]; then task="$(cat)"; fi
    payload="$(AH_NAME="$title" AH_TASK="$task" python3 -c 'import json, os; print(json.dumps({"name": os.environ["AH_NAME"], "task": os.environ["AH_TASK"]}))')"
    hub_api POST "/api/me/relay/background" -d "$payload"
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
  background <title> <task|->
  start <projectId> <agentId> <prompt|-> [--name <title>] [--mode consult|manual|review]
  send <sessionId> <message|->
USAGE
    ;;
  *)
    usage_die "unknown subcommand: $cmd (try relay.sh help)"
    ;;
esac
