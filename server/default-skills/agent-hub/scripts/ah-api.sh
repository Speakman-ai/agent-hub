#!/usr/bin/env bash
# scripts/ah-api.sh — single source of auth truth for the agent-hub skill.
#
# Every other wrapper in this directory resolves the API key through this
# script (either by invoking it or by sourcing it). Do NOT inline
# ${AGENT_HUB_API_KEY} reads anywhere else.
#
# Usage (CLI):
#   ah-api.sh <METHOD> <PATH> [curl args...]
#   ah-api.sh GET /api/health
#   ah-api.sh POST /api/projects/agent-hub/board/cards -d '{"title":"foo"}'
#
# Usage (library — source instead of exec):
#   source "$(dirname "$0")/ah-api.sh"   # exposes ah_api(), ah_resolve_key()
#
# Key resolution precedence (first non-empty wins):
#   1. $AGENT_HUB_API_KEY env var
#   2. Spawn-creds file at $AGENT_HUB_SPAWN_CREDS_DIR/$AGENT_HUB_SESSION_ID.token
#      (or under $AGENT_HUB_DATA_DIR/spawn-creds/)
#      (when both env vars set) — written by the server on /api/auth/setup
#      and at spawn time. Lets long-running agents recover from mid-flight
#      auth changes without a session restart.
#   3. Spawn-creds file at ~/.agent-hub/data/spawn-creds/$AGENT_HUB_SESSION_ID.token
#      (when AGENT_HUB_SESSION_ID set, AGENT_HUB_DATA_DIR unset/empty)
#   4. apiKey in $AGENT_HUB_DATA_DIR/config.json (when AGENT_HUB_DATA_DIR is set)
#   5. apiKey in ~/.agent-hub/data/config.json
#   6. (none — request sent without x-api-key header)
#
# Base URL:
#   $AGENT_HUB_URL (default http://localhost:3051)
#
# Exits with the underlying curl exit code on transport failure or non-2xx.

set -euo pipefail

: "${AGENT_HUB_URL:=http://localhost:3051}"

# ah_resolve_key — echoes the resolved API key (or empty string) to stdout.
ah_resolve_key() {
  if [[ -n "${AGENT_HUB_API_KEY:-}" ]]; then
    printf '%s' "$AGENT_HUB_API_KEY"
    return 0
  fi

  # ── Spawn-creds file (per-session, written by the server) ──────
  # Read fresh on every call so a credential rotation or a /api/auth/setup
  # that minted a key for this session is picked up without a restart.
  if [[ -n "${AGENT_HUB_SESSION_ID:-}" ]]; then
    local creds_candidates=()
    if [[ -n "${AGENT_HUB_SPAWN_CREDS_DIR:-}" ]]; then
      creds_candidates+=("$AGENT_HUB_SPAWN_CREDS_DIR/${AGENT_HUB_SESSION_ID}.token")
    fi
    if [[ -n "${AGENT_HUB_DATA_DIR:-}" ]]; then
      creds_candidates+=("$AGENT_HUB_DATA_DIR/spawn-creds/${AGENT_HUB_SESSION_ID}.token")
    fi
    creds_candidates+=("$HOME/.agent-hub/data/spawn-creds/${AGENT_HUB_SESSION_ID}.token")
    local cfile
    for cfile in ${creds_candidates[@]+"${creds_candidates[@]}"}; do
      [[ -r "$cfile" ]] || continue
      # The file holds the raw token, written 0600 by the server.
      # tr trims any stray newline a careless writer might leave.
      local tok
      tok="$(tr -d '\r\n' < "$cfile" || true)"
      if [[ -n "$tok" ]]; then
        printf '%s' "$tok"
        return 0
      fi
    done
  fi

  # ── apiKey from config.json (legacy break-glass shared secret) ──
  local candidates=()
  if [[ -n "${AGENT_HUB_DATA_DIR:-}" ]]; then
    candidates+=("$AGENT_HUB_DATA_DIR/config.json")
  fi
  candidates+=("$HOME/.agent-hub/data/config.json")

  local cfg
  for cfg in ${candidates[@]+"${candidates[@]}"}; do
    [[ -r "$cfg" ]] || continue
    local key=""
    if command -v jq >/dev/null 2>&1; then
      key="$(jq -r '.apiKey // empty' "$cfg" 2>/dev/null || true)"
    else
      # POSIX-ish fallback: grep the first "apiKey": "..." occurrence.
      # Only handles simple string values — good enough for config.json which
      # the server writes itself without escape sequences.
      key="$(sed -n 's/.*"apiKey"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$cfg" | head -n1 || true)"
    fi
    if [[ -n "$key" ]]; then
      printf '%s' "$key"
      return 0
    fi
  done
  printf ''
}

# ah_use_board_target — called by the board, kanban, epic and wiki wrappers
# only. A session of a desktop-app project linked to a Hub is spawned with
# AGENT_HUB_BOARD_URL and AGENT_HUB_BOARD_PROJECT_ID, which name the desktop
# app's own server and project; its Hub gateway forwards these calls to the
# Hub project. When AGENT_HUB_BOARD_URL is unset nothing changes.
ah_use_board_target() {
  if [[ -n "${AGENT_HUB_BOARD_URL:-}" ]]; then
    AGENT_HUB_URL="$AGENT_HUB_BOARD_URL"
    PROJECT_ID="${AGENT_HUB_BOARD_PROJECT_ID:-${PROJECT_ID:-}}"
    AH_BOARD_PROXY=1
  fi
}

# _ah_api_emit_failure — print HTTP status + JSON body + auth hint to stderr.
_ah_api_emit_failure() {
  local method="$1"
  local path="$2"
  local http_code="$3"
  local body_file="$4"
  local had_key="$5"

  # Hub gateway refusals (Hub offline, signed out) lead with the gateway's own
  # message so the reason is the first thing the agent reads.
  if [[ "${AH_BOARD_PROXY:-}" == "1" && -s "$body_file" ]] &&
    grep -Eq '"code"[[:space:]]*:[[:space:]]*"(hub_offline|hub_slow|hub_auth|project_ambiguous)"' "$body_file"; then
    local proxy_msg
    proxy_msg="$(sed -n 's/.*"error"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$body_file" | head -n1)"
    [[ -n "$proxy_msg" ]] && echo "ah_api: ${proxy_msg}" >&2
  fi
  echo "ah_api: HTTP ${http_code} on ${method} ${path}" >&2
  if [[ -s "$body_file" ]]; then
    cat "$body_file" >&2
    echo >&2
  fi
  if [[ "$http_code" == "409" ]] &&
    grep -Eq '"code"[[:space:]]*:[[:space:]]*"version_conflict"' "$body_file"; then
    local page_slug="${path##*/wiki/}"
    page_slug="${page_slug%%/*}"
    cat >&2 <<EOF
Somebody else saved this page after you read it, so your text does not have their change. Nothing was saved.
  1. wiki.sh read $page_slug             (the page as it is now)
  2. Apply your change to that text. Do not send your old copy again.
  3. Save again.
What changed: wiki.sh versions $page_slug, then wiki.sh version $page_slug <n>.
EOF
  fi
  if [[ "$http_code" == "401" || "$http_code" == "403" ]]; then
    if [[ "$had_key" != "1" ]]; then
      echo "ah_api: no API key was sent (AGENT_HUB_API_KEY empty and spawn-creds file missing)." >&2
      echo "ah_api: use scripts/kanban-create-card.sh or scripts/board.sh — not raw curl without auth." >&2
      if [[ -n "${AGENT_HUB_SESSION_ID:-}" ]]; then
        echo "ah_api: expected spawn-creds at \$AGENT_HUB_SPAWN_CREDS_DIR/\$AGENT_HUB_SESSION_ID.token" >&2
      fi
    else
      echo "ah_api: API key was sent but rejected — token may be revoked or the Hub URL may point at the wrong host." >&2
    fi
  fi
}

# Wiki saves state which version of the page they were based on, so a page that
# changed in between is not overwritten (the server answers 409). The version is
# the one this session last read or saved, noted here by ah_api on every wiki
# page it returns. No note means the session never read the page: a save is then
# refused, because its text cannot contain what the page says now.

# _ah_wiki_notes_dir — this session's private notes folder; fails if it is not ours.
_ah_wiki_notes_dir() {
  local dir="${TMPDIR:-/tmp}/ah-wiki-$(id -u)-${AGENT_HUB_SESSION_ID:-no-session}"
  mkdir -p -m 700 "$dir" 2>/dev/null || return 1
  [[ -d "$dir" && ! -L "$dir" && -O "$dir" ]] || return 1
  printf '%s' "$dir"
}

# _ah_wiki_note_page <project> <body-file> — note "<page id> <version>" of the
# page in an API response. Never fails the call that returned it.
_ah_wiki_note_page() {
  local dir
  dir="$(_ah_wiki_notes_dir)" || return 0
  AH_NOTES="$dir" AH_PROJECT="$1" AH_BODY="$2" python3 - <<'PY' 2>/dev/null || true
import json, os
with open(os.environ["AH_BODY"], encoding="utf-8") as fh:
    page = json.load(fh)
if isinstance(page, dict) and page.get("id") and page.get("slug") and isinstance(page.get("version"), int):
    name = "%s__%s" % (os.environ["AH_PROJECT"], page["slug"])
    if "/" not in name:
        with open(os.path.join(os.environ["AH_NOTES"], name), "w", encoding="utf-8") as fh:
            fh.write("%s %d" % (page["id"], page["version"]))
PY
}

# ah_wiki_prepare_save <slug> <json> [base-version] — print the JSON of a wiki
# save with its baseVersion. Returns 44 when there is no such page, and 4 with
# an explanation on stderr when this session has not read it. A baseVersion in
# the JSON wins; a server without page versions gets the JSON unchanged.
ah_wiki_prepare_save() {
  local slug="$1" json="$2" base="${3:-}" key code page_file dir note="" status=0
  key="$(ah_resolve_key)"
  local args=(-H 'Accept: application/json')
  [[ -n "$key" ]] && args+=(-H "x-api-key: $key")
  [[ -n "${AGENT_HUB_SESSION_ID:-}" ]] &&
    args+=(-H "X-Agent-Hub-Session-Id: $AGENT_HUB_SESSION_ID")
  page_file="$(mktemp)"
  code="$(curl -s -o "$page_file" -w '%{http_code}' ${args[@]+"${args[@]}"} \
    "${AGENT_HUB_URL}/api/projects/$PROJECT_ID/wiki/$slug")" || code="000"
  if [[ "$code" != "200" ]]; then
    rm -f "$page_file"
    [[ "$code" == "404" ]] && return 44
    echo "error: could not check the current version of wiki page '$slug' (HTTP $code). Nothing was saved." >&2
    return 22
  fi
  if dir="$(_ah_wiki_notes_dir)" && [[ -r "$dir/${PROJECT_ID}__${slug}" ]]; then
    note="$(cat "$dir/${PROJECT_ID}__${slug}")"
  fi
  printf '%s' "$json" | AH_PAGE="$page_file" AH_NOTE="$note" AH_BASE="$base" python3 -c '
import json, os, sys

with open(os.environ["AH_PAGE"], encoding="utf-8") as fh:
    page = json.load(fh)
body = json.load(sys.stdin)
noted_id, _, noted = os.environ["AH_NOTE"].partition(" ")
if isinstance(page.get("version"), int) and "baseVersion" not in body:
    if os.environ["AH_BASE"]:
        body["baseVersion"] = int(os.environ["AH_BASE"])
    elif noted_id == page["id"]:
        body["baseVersion"] = int(noted)
    else:
        why = "was deleted and created again" if noted_id else "already exists, and this session has not read it"
        sys.stderr.write(
            "error: wiki page \"%s\" %s. It is at version %d, saved by %s at %s UTC. Nothing was saved.\n"
            "  1. wiki.sh read %s\n"
            "  2. Apply your change to that text.\n"
            "  3. Save again.\n"
            % (page["slug"], why, page["version"], page.get("updated_by"), page.get("updated_at"), page["slug"])
        )
        sys.exit(4)
print(json.dumps(body))
' || status=$?
  rm -f "$page_file"
  return "$status"
}

# ah_api <METHOD> <PATH> [curl args...] — JSON-aware curl wrapper. Emits the
# raw response body to stdout. Fails (exit 22) on non-2xx with the response
# body and an auth hint printed to stderr.
ah_api() {
  if [[ $# -lt 2 ]]; then
    echo "ah_api: usage: ah_api <METHOD> <PATH> [curl args...]" >&2
    return 2
  fi
  local method="$1"; shift
  local path="$1"; shift

  local auth_args=()
  local key
  key="$(ah_resolve_key)"
  local had_key=0
  if [[ -n "$key" ]]; then
    auth_args+=(-H "x-api-key: $key")
    had_key=1
  fi

  # Attach the acting session id so server routes that attribute work to a
  # session owner (kanban card linking, native PR author) can resolve it even
  # when the request authenticates with the global break-glass apiKey, which
  # carries no per-user identity. Harmless on routes that ignore the header.
  # Skip it when the caller already passed one (board.sh / kanban-create-card.sh
  # do): curl would send the header twice and Node joins the copies into
  # "id, id", which then gets stored as the card's session_id.
  local caller_sent_session=0 arg
  for arg in "$@"; do
    shopt -s nocasematch
    [[ "$arg" == X-Agent-Hub-Session-Id:* ]] && caller_sent_session=1
    shopt -u nocasematch
  done
  if [[ -n "${AGENT_HUB_SESSION_ID:-}" && "$caller_sent_session" -eq 0 ]]; then
    auth_args+=(-H "X-Agent-Hub-Session-Id: $AGENT_HUB_SESSION_ID")
  fi

  local body_file
  body_file="$(mktemp)"
  local http_code
  http_code="$(
    curl -sS -X "$method" \
      ${auth_args[@]+"${auth_args[@]}"} \
      -H 'Content-Type: application/json' \
      -H 'Accept: application/json' \
      -o "$body_file" \
      -w '%{http_code}' \
      "${AGENT_HUB_URL}${path}" \
      "$@" || echo "000"
  )"

  if [[ "$http_code" == "000" ]]; then
    rm -f "$body_file"
    if [[ "${AH_BOARD_PROXY:-}" == "1" ]]; then
      echo "ah_api: could not reach the local Agent Hub proxy at ${AGENT_HUB_URL}" >&2
    fi
    return 7
  fi

  if [[ "$http_code" -lt 200 || "$http_code" -ge 300 ]]; then
    _ah_api_emit_failure "$method" "$path" "$http_code" "$body_file" "$had_key"
    rm -f "$body_file"
    return 22
  fi

  # A wiki page read or saved: a read of one page, or any create, update or restore.
  if [[ "$path" =~ ^/api/projects/([^/]+)/wiki(/[^?]*)?$ ]] &&
    { [[ "$method" != GET ]] || [[ "${BASH_REMATCH[2]:-}" =~ ^/[^/]+$ ]]; }; then
    [[ "$path" =~ ^/api/projects/([^/]+)/ ]]
    _ah_wiki_note_page "${BASH_REMATCH[1]}" "$body_file"
  fi

  cat "$body_file"
  rm -f "$body_file"
}

# ah_create_card [curl args...] — POST a new card to $PROJECT_ID's board and
# print it. The server answers 200 with an existing card when the title or the
# session already has one, and says so only in a response header. That case
# returns 3 with an explanation on stderr and nothing on stdout, so a caller
# can never mistake the existing card for a new one.
ah_create_card() {
  local headers_file card match status=0
  headers_file="$(mktemp)"
  card="$(ah_api POST "/api/projects/$PROJECT_ID/board/cards" -D "$headers_file" "$@")" || status=$?
  match="$(tr -d '\r' <"$headers_file" |
    awk -F': *' 'tolower($1) == "x-agent-hub-card-deduplicated" { v = $2 } END { print v }')"
  rm -f "$headers_file"
  [[ "$status" -eq 0 ]] || return "$status"
  if [[ -z "$match" ]]; then
    printf '%s\n' "$card"
    return 0
  fi

  local existing
  existing="$(printf '%s' "$card" | python3 -c '
import json, sys
c = json.load(sys.stdin)
print("%s \"%s\"" % (c["id"], c["title"]))
' 2>/dev/null)" || existing="$card"
  case "$match" in
    session)
      echo "error: no card was created: the session is already linked to card $existing." >&2
      echo "If this is the same task, use that card. For a separate follow-up card, run kanban-create-card.sh with --unlinked (board.sh create: put \"sessionId\": null in the JSON)." >&2
      ;;
    title)
      echo "error: no card was created: this board already has a card with that title: $existing." >&2
      echo "If this is the same task, use that card. For a separate card, choose a different title." >&2
      ;;
    *)
      echo "error: no card was created: the server returned an existing card ($match match): $existing." >&2
      ;;
  esac
  return 3
}

_ah_api_usage() {
  cat <<'EOF'
usage: ah-api.sh <METHOD> <PATH> [curl args...]

Proxies any HTTP call against the Agent Hub API with auth + JSON headers.
Resolves the API key from (in order):
  1. $AGENT_HUB_API_KEY
  2. $AGENT_HUB_SPAWN_CREDS_DIR/$AGENT_HUB_SESSION_ID.token, or the same file
     under $AGENT_HUB_DATA_DIR/spawn-creds/
  3. ~/.agent-hub/data/spawn-creds/$AGENT_HUB_SESSION_ID.token
  4. $AGENT_HUB_DATA_DIR/config.json  (apiKey field)
  5. ~/.agent-hub/data/config.json    (apiKey field)

Environment:
  AGENT_HUB_URL         (default http://localhost:3051)
  AGENT_HUB_BOARD_URL   set in sessions of a desktop project linked to a Hub;
                        board/kanban/epic/wiki wrappers use it instead of
                        AGENT_HUB_URL (ah-api.sh itself does not)
  AGENT_HUB_API_KEY     optional; overrides file fallbacks
  AGENT_HUB_SPAWN_CREDS_DIR  injected by server at spawn; where the token file is
  AGENT_HUB_DATA_DIR    optional alternate data dir
  AGENT_HUB_SESSION_ID  injected by server at spawn; enables spawn-creds lookup

Examples:
  ah-api.sh GET  /api/health
  ah-api.sh GET  /api/projects/agent-hub/board
  ah-api.sh POST /api/projects/agent-hub/board/cards -d '{"title":"foo"}'

Exit codes:
  0  success (2xx response)
  2  bad invocation (missing args, --help)
  *  curl exit code (e.g. 22 for HTTP error, 7 for connection refused)
EOF
}

# Only execute the CLI frontend when run directly, not when sourced.
# BASH_SOURCE[0] is this file; if it equals $0 we're being executed.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  case "${1:-}" in
    -h|--help|help|'')
      _ah_api_usage
      [[ -z "${1:-}" ]] && exit 2 || exit 0
      ;;
  esac
  ah_api "$@"
fi
