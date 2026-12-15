#!/usr/bin/env bash
# scripts/sessions.sh — sessions + messages + ask-mode wrapper.
#
# Subcommands:
#   list <agentId>                     list sessions for an agent
#   messages <sessionId>               message history for a session
#   ask-mode <sessionId> true|false    toggle plan-mode on the session
#   send <workerSessionId> <body|->    epic manager only: message one of its worker sessions
#   set-mode <sessionId> <level>       set Build level or Consult: manual (Build),
#                                      review (Build and Review), push (Build and Push),
#                                      merge (Auto Merge), consult
#   cancel <sessionId>                 stop the session's running turn (the Stop button)
#
# set-mode and cancel act on the session you name, not your own, and only on
# sessions the caller owns (others answer 404). Levels push and merge let
# Finalize push or merge on its own: get the person's approval first.
#
# There is deliberately no subcommand that starts a session. Agents start one
# only through an `agenthub:forward` card, which the person reviews and starts.

set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_common.sh
source "$DIR/_common.sh"

# Session ids go into the URL path; refuse anything that could change it.
_check_sid() {
  [[ "$1" =~ ^[A-Za-z0-9._:-]+$ ]] || usage_die "invalid session id: $1"
}

cmd="${1:-help}"
shift || true

case "$cmd" in
  list)
    agent="${1:-}"
    [[ -n "$agent" ]] || usage_die "usage: sessions.sh list <agentId>"
    hub_api GET "/api/agents/$agent/sessions"
    ;;
  messages)
    sid="${1:-}"
    [[ -n "$sid" ]] || usage_die "usage: sessions.sh messages <sessionId>"
    hub_api GET "/api/sessions/$sid/messages"
    ;;
  ask-mode)
    sid="${1:-}"; flag="${2:-}"
    [[ -n "$sid" && -n "$flag" ]] || usage_die "usage: sessions.sh ask-mode <sessionId> true|false"
    case "$flag" in
      true|false) ;;
      *) usage_die "enabled must be 'true' or 'false'" ;;
    esac
    hub_api PUT "/api/sessions/$sid/ask-mode" -d "{\"enabled\":$flag}"
    ;;
  send)
    sid="${1:-}"; body="${2:-}"
    [[ -n "$sid" && -n "$body" ]] || usage_die "usage: sessions.sh send <workerSessionId> <body|->"
    if [[ "$body" == "-" ]]; then body="$(cat)"; fi
    payload="$(AH_BODY="$body" python3 -c 'import json, os; print(json.dumps({"content": os.environ["AH_BODY"]}))')"
    hub_api POST "/api/sessions/$sid/epic-manager-message" -d "$payload"
    ;;
  set-mode)
    sid="${1:-}"; level="${2:-}"
    [[ -n "$sid" && -n "$level" ]] || usage_die "usage: sessions.sh set-mode <sessionId> manual|review|push|merge|consult"
    _check_sid "$sid"
    # One PATCH, like the session's level picker: a Build level also leaves
    # Consult, Design or another non-shipping mode for chat.
    case "$level" in
      manual|review|push|merge)
        payload="{\"session_mode\":\"chat\",\"finalize_automation\":\"$level\"}" ;;
      consult)
        payload='{"session_mode":"consult"}' ;;
      *) usage_die "level must be one of: manual, review, push, merge, consult" ;;
    esac
    hub_api PATCH "/api/sessions/$sid" -d "$payload"
    ;;
  cancel)
    sid="${1:-}"
    [[ -n "$sid" ]] || usage_die "usage: sessions.sh cancel <sessionId>"
    _check_sid "$sid"
    hub_api POST "/api/sessions/$sid/cancel"
    ;;
  help|-h|--help|'')
    cat <<EOF
usage: sessions.sh <subcommand> [args]
  list <agentId>
  messages <sessionId>
  ask-mode <sessionId> true|false
  send <workerSessionId> <body|->
  set-mode <sessionId> manual|review|push|merge|consult
  cancel <sessionId>
EOF
    ;;
  *)
    usage_die "unknown subcommand: $cmd (try sessions.sh help)"
    ;;
esac
