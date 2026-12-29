#!/usr/bin/env bash
# scripts/kanban-create-card.sh — create a kanban card with flag-based args.
#
# Usage:
#   kanban-create-card.sh [options]
#
# Options:
#   --title <str>         card title (required unless --template-id supplies one)
#   --column <name>       column name (default: To Do). Resolved via
#                         resolve-column-id.sh.
#   --description <str>   card description (supports markdown)
#   --priority <level>    one of: low, medium, high, urgent (default: medium)
#   --labels <csv>        comma-separated labels (e.g. bug,urgent)
#   --assignee <str>      assignee string
#   --epic-id <uuid>      link to an epic
#   --template-id <uuid>  apply defaults from a server card template
#   --session-id <id>     link card to a session (default: $AGENT_HUB_SESSION_ID)
#   --unlinked            do not link the card to any session; for a follow-up
#                         card when the session already has its own
#   -h, --help            print this help
#
# Environment:
#   PROJECT_ID   required
#   AGENT_HUB_URL / API key — resolved by ah-api.sh
#
# Exit codes:
#   0  created; JSON card returned on stdout
#   2  bad invocation
#   3  no card created: the title or the session already has one (named on
#      stderr); nothing on stdout, and --epic-id is not applied
#   *  curl / API error

set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./ah-api.sh
source "$DIR/ah-api.sh"
# Linked local project: go to the remote project's board and wiki.
ah_use_board_target

_usage() {
  cat <<'EOF'
usage: kanban-create-card.sh [--title <str>] [options]

Create a kanban card on the board for $PROJECT_ID.

Options:
  --title <str>         card title (required unless --template-id provides one)
  --column <name>       column name (default: To Do)
  --description <str>   markdown description
  --priority <level>    low | medium | high | urgent (default: medium)
  --labels <csv>        comma-separated labels
  --assignee <str>      assignee
  --epic-id <uuid>      link to epic
  --template-id <uuid>  apply defaults from a card template
  --session-id <id>     link to session (default: $AGENT_HUB_SESSION_ID)
  --unlinked            do not link to any session; use for a follow-up card
                        when this session already has its own card
  -h, --help            print this help

Example:
  PROJECT_ID=agent-hub kanban-create-card.sh \
    --title "Fix auth race condition" \
    --column "To Do" \
    --priority high \
    --labels bug,security \
    --session-id "$AGENT_HUB_SESSION_ID"

Exit code 3: no card was created because the title or the session already has
one. The existing card is named on stderr and is left unchanged.
EOF
}

title=""
column="To Do"
description=""
priority="medium"
priority_set=0
labels=""
assignee=""
epic_id=""
template_id=""
session_id=""
unlinked=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --title)        title="${2:-}"; shift 2 ;;
    --column)       column="${2:-}"; shift 2 ;;
    --description)  description="${2:-}"; shift 2 ;;
    --priority)     priority="${2:-}"; priority_set=1; shift 2 ;;
    --labels)       labels="${2:-}"; shift 2 ;;
    --assignee)     assignee="${2:-}"; shift 2 ;;
    --epic-id)      epic_id="${2:-}"; shift 2 ;;
    --template-id)  template_id="${2:-}"; shift 2 ;;
    --session-id)   session_id="${2:-}"; shift 2 ;;
    --unlinked)     unlinked=1; shift ;;
    -h|--help|help) _usage; exit 0 ;;
    *)
      echo "error: unknown option '$1'" >&2
      _usage >&2
      exit 2
      ;;
  esac
done

if [[ "$unlinked" -eq 1 && -n "$session_id" ]]; then
  echo "error: --unlinked and --session-id cannot be used together" >&2
  exit 2
fi

if [[ -n "$template_id" ]]; then
  template_json="$("$DIR/kanban-card-templates.sh" get "$template_id")"
  title="$(
    AH_TITLE="$title" AH_TEMPLATE="$template_json" python3 <<'PY'
import json, os, sys
title = os.environ.get("AH_TITLE", "").strip()
tpl = json.loads(os.environ["AH_TEMPLATE"])
if not title:
    title = (tpl.get("title") or tpl.get("name") or "").strip()
if not title:
    sys.stderr.write("error: template has no title; pass --title\n")
    sys.exit(1)
print(title)
PY
  )"
  if [[ -z "$description" ]]; then
    description="$(AH_TEMPLATE="$template_json" python3 -c 'import json,os; print(json.loads(os.environ["AH_TEMPLATE"]).get("description") or "")')"
  fi
  if [[ "$priority_set" -eq 0 ]]; then
    priority="$(AH_TEMPLATE="$template_json" python3 -c 'import json,os; print(json.loads(os.environ["AH_TEMPLATE"]).get("priority") or "medium")')"
  fi
  if [[ -z "$labels" ]]; then
    labels="$(AH_TEMPLATE="$template_json" python3 -c 'import json,os; print(json.loads(os.environ["AH_TEMPLATE"]).get("labels") or "")')"
  fi
  if [[ -z "$epic_id" ]]; then
    epic_id="$(AH_TEMPLATE="$template_json" python3 -c 'import json,os; print(json.loads(os.environ["AH_TEMPLATE"]).get("epicId") or "")')"
  fi
fi

if [[ -z "$title" ]]; then
  echo "error: --title is required (or pass --template-id with a titled template)" >&2
  exit 2
fi
if [[ "$unlinked" -eq 0 && -z "${session_id:-}" && -n "${AGENT_HUB_SESSION_ID:-}" ]]; then
  session_id="$AGENT_HUB_SESSION_ID"
fi
if [[ -z "${PROJECT_ID:-}" ]]; then
  echo "error: PROJECT_ID must be set" >&2
  exit 2
fi
case "$priority" in
  low|medium|high|urgent) ;;
  *)
    echo "error: --priority must be one of: low, medium, high, urgent (got '$priority')" >&2
    exit 2
    ;;
esac

# Resolve column name → UUID via the sibling script; surface its error verbatim.
column_id="$("$DIR/resolve-column-id.sh" "$column")"

# Build JSON body with python3 for safe escaping (titles may contain quotes).
# NB: POST /board/cards does NOT accept epic_id — epic linking is a separate
# endpoint (`POST /board/cards/:id/epic`). We omit epic from the create payload
# and chain a second call below if --epic-id was supplied.
body="$(
  AH_TITLE="$title" \
  AH_DESC="$description" \
  AH_COL="$column_id" \
  AH_PRIO="$priority" \
  AH_LABELS="$labels" \
  AH_ASSIGNEE="$assignee" \
  AH_SESSION="$session_id" \
  AH_UNLINKED="$unlinked" \
  python3 <<'PY'
import json, os
payload = {
    "title":       os.environ["AH_TITLE"],
    "columnId":    os.environ["AH_COL"],
    "priority":    os.environ["AH_PRIO"],
}
for key, env in [
    ("description", "AH_DESC"),
    ("labels",      "AH_LABELS"),
    ("assignee",    "AH_ASSIGNEE"),
    ("session_id",  "AH_SESSION"),
]:
    v = os.environ.get(env, "")
    if v:
        payload[key] = v
if os.environ["AH_UNLINKED"] == "1":
    payload["sessionId"] = None
print(json.dumps(payload))
PY
)"

card_create_args=(-d "$body")
if [[ "$unlinked" -eq 1 ]]; then
  # A header with no value makes curl send none, and stops ah_api adding its own.
  card_create_args+=(-H "X-Agent-Hub-Session-Id:")
elif [[ -n "$session_id" ]]; then
  card_create_args+=(-H "X-Agent-Hub-Session-Id: $session_id")
fi
# Exits here when the server returned an existing card, so the epic link below
# only ever touches a card this run created.
card_json="$(ah_create_card ${card_create_args[@]+"${card_create_args[@]}"})"

# Chain the epic link when requested. Failing this leaves the card created but
# unlinked — surface that by exiting non-zero so the caller can retry or fix.
if [[ -n "$epic_id" ]]; then
  card_id="$(
    AH_CARD="$card_json" python3 -c '
import json, os, sys
c = json.loads(os.environ["AH_CARD"])
cid = c.get("id")
if not cid:
    sys.stderr.write("error: create response had no id field\n")
    sys.exit(1)
print(cid)
'
  )"
  if ! linked_json="$(
    ah_api POST "/api/projects/$PROJECT_ID/board/cards/$card_id/epic" \
      -d "{\"epicId\":\"$epic_id\"}"
  )"; then
    echo "error: card $card_id created but epic link failed (epicId=$epic_id)" >&2
    exit 1
  fi
  printf '%s\n' "$linked_json"
else
  printf '%s\n' "$card_json"
fi
