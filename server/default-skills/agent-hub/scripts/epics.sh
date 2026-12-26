#!/usr/bin/env bash
# scripts/epics.sh — kanban epics wrapper.
#
# Subcommands:
#   list                        list epics for $PROJECT_ID
#   create <json>               POST a new epic
#   link   <cardId> <epicId>    attach a card to an epic (PUT cards/:id with epic_id)
#   unlink <cardId>             detach a card (sets epic_id to null)
#   hold <epicId> card|phase <id> <question>
#                               manager only: stop offering a card or phase
#                               until a person answers in the manager chat
#   holds   <epicId>            list open holds
#   release <epicId> <holdId>   drop a hold without waiting for an answer

set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_common.sh
source "$DIR/_common.sh"
# Linked local project: go to the remote project's board and wiki.
ah_use_board_target

require_var PROJECT_ID

cmd="${1:-help}"
shift || true

case "$cmd" in
  list)
    hub_api GET "/api/projects/$PROJECT_ID/board/epics"
    ;;
  create)
    body="${1:-}"
    [[ -n "$body" ]] || usage_die "usage: epics.sh create '<json>'"
    hub_api POST "/api/projects/$PROJECT_ID/board/epics" -d "$body"
    ;;
  link)
    card="${1:-}"; epic="${2:-}"
    [[ -n "$card" && -n "$epic" ]] || usage_die "usage: epics.sh link <cardId> <epicId>"
    hub_api PUT "/api/projects/$PROJECT_ID/board/cards/$card" \
      -d "{\"epic_id\":\"$epic\"}"
    ;;
  unlink)
    card="${1:-}"
    [[ -n "$card" ]] || usage_die "usage: epics.sh unlink <cardId>"
    hub_api PUT "/api/projects/$PROJECT_ID/board/cards/$card" \
      -d '{"epic_id":null}'
    ;;
  hold)
    epic="${1:-}"; kind="${2:-}"; id="${3:-}"; question="${4:-}"
    [[ -n "$epic" && -n "$id" && -n "$question" && ("$kind" == card || "$kind" == phase) ]] \
      || usage_die "usage: epics.sh hold <epicId> card|phase <id> <question>"
    body="$(python3 -c 'import json, sys; print(json.dumps({sys.argv[1] + "Id": sys.argv[2], "question": sys.argv[3]}))' \
      "$kind" "$id" "$question")"
    hub_api POST "/api/projects/$PROJECT_ID/board/epics/$epic/holds" -d "$body"
    ;;
  holds)
    epic="${1:-}"
    [[ -n "$epic" ]] || usage_die "usage: epics.sh holds <epicId>"
    hub_api GET "/api/projects/$PROJECT_ID/board/epics/$epic/holds"
    ;;
  release)
    epic="${1:-}"; hold="${2:-}"
    [[ -n "$epic" && -n "$hold" ]] || usage_die "usage: epics.sh release <epicId> <holdId>"
    hub_api DELETE "/api/projects/$PROJECT_ID/board/epics/$epic/holds/$hold"
    ;;
  help|-h|--help|'')
    cat <<EOF
usage: epics.sh <subcommand> [args]
  list
  create <json>
  link   <cardId> <epicId>
  unlink <cardId>
  hold    <epicId> card|phase <id> <question>
          (epic manager only) stop offering the card or phase until a person
          answers in this chat
  holds   <epicId>
  release <epicId> <holdId>
EOF
    ;;
  *)
    usage_die "unknown subcommand: $cmd (try epics.sh help)"
    ;;
esac
