#!/usr/bin/env bash
# scripts/wiki.sh — project wiki wrapper (FTS5 search + CRUD).
#
# Subcommands:
#   search <query>              FTS query (q=)
#   list   [category]           list all pages, optionally filter by category
#   read   <slug>               fetch a single page
#   create <json>               create a page
#   update <slug> <json>        update a page this session has read
#   versions <slug>             list a page's versions, newest first
#   version <slug> <n>          fetch one version with its text
#   restore <slug> <n>          make an earlier version the page's text again
#   document-backfill [limit]   start an on-demand docs-agent wiki review
#   files  [folder]             list uploaded files (optionally one folder)
#   upload <file> [folder]      upload a document; its text is indexed for search

set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_common.sh
source "$DIR/_common.sh"
# Linked local project: go to the remote project's board and wiki.
ah_use_board_target

require_var PROJECT_ID

cmd="${1:-help}"
shift || true

url_encode() {
  # BSD/GNU-portable minimal url encoder for query values (ASCII-only;
  # multi-byte UTF-8 chars will be mangled)
  local raw="$1"
  local out=""
  local i ch
  for (( i=0; i<${#raw}; i++ )); do
    ch="${raw:i:1}"
    case "$ch" in
      [a-zA-Z0-9._~-]) out+="$ch" ;;
      *) printf -v hex '%%%02X' "'$ch"; out+="$hex" ;;
    esac
  done
  printf '%s' "$out"
}

if [[ ( "$cmd" == files || "$cmd" == upload ) && "${AH_BOARD_PROXY:-}" == "1" ]]; then
  echo "wiki.sh $cmd: uploaded files are not reachable from a session linked to a remote Hub. Use the remote Hub's web app." >&2
  exit 2
fi

case "$cmd" in
  search)
    q="${1:-}"
    [[ -n "$q" ]] || usage_die "usage: wiki.sh search '<query>'"
    hub_api GET "/api/projects/$PROJECT_ID/wiki?q=$(url_encode "$q")"
    ;;
  list)
    cat_q="${1:-}"
    if [[ -n "$cat_q" ]]; then
      hub_api GET "/api/projects/$PROJECT_ID/wiki?category=$(url_encode "$cat_q")"
    else
      hub_api GET "/api/projects/$PROJECT_ID/wiki"
    fi
    ;;
  read)
    slug="${1:-}"
    [[ -n "$slug" ]] || usage_die "usage: wiki.sh read <slug>"
    hub_api GET "/api/projects/$PROJECT_ID/wiki/$slug"
    ;;
  create)
    body="${1:-}"
    [[ -n "$body" ]] || usage_die "usage: wiki.sh create '<json>'"
    hub_api POST "/api/projects/$PROJECT_ID/wiki" -d "$body"
    ;;
  update)
    slug="${1:-}"; body="${2:-}"
    [[ -n "$slug" && -n "$body" ]] || usage_die "usage: wiki.sh update <slug> '<json>'"
    status=0
    prepared="$(ah_wiki_prepare_save "$slug" "$body")" || status=$?
    if [[ "$status" -eq 44 ]]; then
      echo "error: there is no wiki page '$slug'. Nothing was saved." >&2
      exit 22
    fi
    [[ "$status" -eq 0 ]] || exit "$status"
    printf '%s' "$prepared" | hub_api PUT "/api/projects/$PROJECT_ID/wiki/$slug" --data-binary @-
    ;;
  versions)
    slug="${1:-}"
    [[ -n "$slug" ]] || usage_die "usage: wiki.sh versions <slug>"
    hub_api GET "/api/projects/$PROJECT_ID/wiki/$slug/versions"
    ;;
  version)
    slug="${1:-}"; version="${2:-}"
    [[ -n "$slug" && "$version" =~ ^[0-9]+$ ]] || usage_die "usage: wiki.sh version <slug> <n>"
    hub_api GET "/api/projects/$PROJECT_ID/wiki/$slug/versions/$version"
    ;;
  restore)
    slug="${1:-}"; version="${2:-}"
    [[ -n "$slug" && "$version" =~ ^[0-9]+$ ]] || usage_die "usage: wiki.sh restore <slug> <n>"
    # Based on the version the page has now: a save that lands meanwhile is not replaced.
    versions="$(hub_api GET "/api/projects/$PROJECT_ID/wiki/$slug/versions")"
    current="$(printf '%s' "$versions" |
      python3 -c 'import json, sys; print(json.load(sys.stdin)["currentVersion"])')"
    hub_api POST "/api/projects/$PROJECT_ID/wiki/$slug/versions/$version/restore" \
      -d "{\"baseVersion\":$current}"
    ;;
  document-backfill)
    limit="${1:-}"
    if [[ -n "$limit" ]]; then
      hub_api POST "/api/projects/$PROJECT_ID/wiki/document-backfill" -d "{\"limit\":${limit}}"
    else
      hub_api POST "/api/projects/$PROJECT_ID/wiki/document-backfill" -d '{}'
    fi
    ;;
  files)
    folder="${1:-}"
    if [[ -n "$folder" ]]; then
      hub_api GET "/api/projects/$PROJECT_ID/wiki-files?folder=$(url_encode "$folder")"
    else
      hub_api GET "/api/projects/$PROJECT_ID/wiki-files"
    fi
    ;;
  upload)
    file="${1:-}"; folder="${2:-}"
    [[ -n "$file" ]] || usage_die "usage: wiki.sh upload <file> [folder]"
    [[ -f "$file" ]] || usage_die "wiki.sh upload: no such file: $file"
    qs="filename=$(url_encode "$(basename "$file")")"
    [[ -n "$folder" ]] && qs+="&folder=$(url_encode "$folder")"
    # The server stores raw bytes and infers the type from the extension.
    hub_api POST "/api/projects/$PROJECT_ID/wiki-files?$qs" --data-binary @"$file"
    ;;
  help|-h|--help|'')
    cat <<EOF
usage: wiki.sh <subcommand> [args]
  search <query>
  list   [category]
  read   <slug>
  create <json>
  update <slug> <json>        read the page first; refused when it changed since
  versions <slug>             earlier versions, newest first (who and when)
  version <slug> <n>          one version with its text
  restore <slug> <n>          make version <n> the page's text again
  document-backfill [limit]   review oldest undocumented Done cards (on demand)
  files  [folder]             list uploaded files
  upload <file> [folder]      upload a document (PDF, DOCX, MD, HTML, text) into a folder
EOF
    ;;
  *)
    usage_die "unknown subcommand: $cmd (try wiki.sh help)"
    ;;
esac
