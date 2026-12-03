#!/usr/bin/env bash
# scripts/notes.sh — read the project's notes and memory.
#
# Subcommands:
#   list   [query]   list project notes, or search them when a query is given
#   read   <id>      fetch one note
#   memory           MEMORY.md and the 14 newest daily notes
#
# In a session of a local project linked to a remote Hub these read the
# remote project's notes and memory through the local proxy (read-only).

set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_common.sh
source "$DIR/_common.sh"
# Linked local project: read the remote project's notes and memory.
ah_use_board_target

_usage() {
  cat <<'USAGE'
usage: notes.sh <list [query] | read <id> | memory>

Read notes and memory for $PROJECT_ID.

Example:
  notes.sh list
  notes.sh list "paycom terminations"
  notes.sh read 3f2a9c
  notes.sh memory
USAGE
}

cmd="${1:-help}"
shift || true

case "$cmd" in
  -h|--help|help)
    _usage
    exit 0
    ;;
esac

require_var PROJECT_ID

case "$cmd" in
  list)
    if [[ $# -gt 0 && -n "$1" ]]; then
      encoded="$(
        AH_Q="$1" python3 -c 'import os, urllib.parse; print(urllib.parse.quote(os.environ["AH_Q"], safe=""))'
      )"
      ah_api GET "/api/projects/$PROJECT_ID/notes?q=$encoded"
    else
      ah_api GET "/api/projects/$PROJECT_ID/notes"
    fi
    ;;
  read)
    [[ $# -eq 1 && -n "$1" ]] || { _usage >&2; exit 2; }
    ah_api GET "/api/projects/$PROJECT_ID/notes/$1"
    ;;
  memory)
    ah_api GET "/api/projects/$PROJECT_ID/memory"
    ;;
  *)
    _usage >&2
    exit 2
    ;;
esac
