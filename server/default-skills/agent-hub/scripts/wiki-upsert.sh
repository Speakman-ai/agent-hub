#!/usr/bin/env bash
# scripts/wiki-upsert.sh — create or update a wiki page from a markdown file.
#
# Usage:
#   wiki-upsert.sh <slug> <path-to-md> [--title <str>] [--category <str>] [--by <user>]
#                  [--base-version <n>]
#
# Behavior:
#   Probes GET /wiki/<slug>. If the page exists, issues a PUT; otherwise POST.
#   The PUT states the version this session last read or saved. The save is
#   refused when the page has changed since, or was never read here.
#   The page title is taken (in precedence order) from: --title flag, the first
#   level-1 heading in the markdown, or the slug itself.
#
#   IMPORTANT: the server (see server/wiki.ts slugify + createPage/updatePage)
#   derives the authoritative slug from the page title. To guarantee the page
#   lives at <slug> as the caller expects, this script computes
#   slugify(effective_title) and refuses to proceed if it does not equal
#   <slug>. The caller either fixes the H1, passes --title to force a
#   slug-compatible title, or adjusts <slug>.
#
# Environment:
#   PROJECT_ID   required
#
# Exit codes:
#   0  success; server's JSON response on stdout
#   2  bad invocation, missing or blank file, or slug/title mismatch
#   4  the page exists and this session has not read it
#   *  curl / API error

set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./ah-api.sh
source "$DIR/ah-api.sh"
# Linked local project: go to the remote project's board and wiki.
ah_use_board_target

_usage() {
  cat <<'EOF'
usage: wiki-upsert.sh <slug> <path-to-md> [options]

Create or update a wiki page from a local markdown file. Updates if the slug
already exists; creates otherwise.

Options:
  --title <str>       page title (default: first H1 in the markdown, or slug)
  --category <str>    category (default: general). Known categories:
                      general, api-docs, architecture, conventions,
                      test-patterns, troubleshooting, onboarding
  --by <user>         updatedBy field (default: this session's agent, else
                      $USER or "agent")
  --base-version <n>  the page version your text is based on (default: the one
                      this session last read or saved)
  -h, --help          print this help

Updating an existing page:
  Read it first (wiki.sh read <slug>) and apply your change to that text. The
  save is refused when somebody else saved the page after you read it.
  Earlier versions: wiki.sh versions <slug>, wiki.sh restore <slug> <n>.

Important:
  The server derives slugs from the page title (lowercase; non [a-z0-9]
  runs → "-"; trim leading/trailing "-"). This script refuses to create
  or update unless slugify(effective_title) == <slug>. Mismatch? Either
  change the H1 in the markdown, pass --title, or use a different <slug>.

Example:
  PROJECT_ID=agent-hub wiki-upsert.sh kanban-api ./kanban-api.md \
    --category api-docs --by agent-hub-backend
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" || "${1:-}" == "help" ]]; then
  _usage; exit 0
fi

if [[ $# -lt 2 ]]; then
  _usage >&2
  exit 2
fi

slug="$1"; shift
md_path="$1"; shift

title_override=""
category="general"
base_version=""
# In a session the server fills in the session's agent.
updated_by=""
[[ -n "${AGENT_HUB_SESSION_ID:-}" ]] || updated_by="${USER:-agent}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --title)    title_override="${2:-}"; shift 2 ;;
    --category) category="${2:-}"; shift 2 ;;
    --by)       updated_by="${2:-}"; shift 2 ;;
    --base-version)
      base_version="${2:-}"; shift 2
      if [[ ! "$base_version" =~ ^[0-9]+$ ]]; then
        echo "error: --base-version needs a version number" >&2
        exit 2
      fi
      ;;
    *)
      echo "error: unknown option '$1'" >&2
      _usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${PROJECT_ID:-}" ]]; then
  echo "error: PROJECT_ID must be set" >&2
  exit 2
fi

if [[ ! -f "$md_path" ]]; then
  echo "error: markdown file not found: $md_path" >&2
  exit 2
fi

# Validate slug/title agreement, then build the JSON body. All of this runs
# in one python3 invocation so the server's slugify rules (see server/wiki.ts)
# are mirrored exactly. The server IGNORES any `slug` field in the POST body;
# we omit it here and instead fail-fast if the effective title would produce
# a different slug than the caller asked for.
body="$(
  AH_SLUG="$slug" \
  AH_TITLE="$title_override" \
  AH_MD="$md_path" \
  AH_CAT="$category" \
  AH_BY="$updated_by" \
  python3 <<'PY'
import json, os, re, sys

def slugify(title: str) -> str:
    # Must match server/wiki.ts slugify(): lowercase, non-[a-z0-9] runs -> "-",
    # trim leading/trailing "-".
    s = re.sub(r'[^a-z0-9]+', '-', title.lower())
    return s.strip('-')

with open(os.environ["AH_MD"], "r", encoding="utf-8") as fh:
    content = fh.read()
if not content.strip():
    sys.stderr.write("error: %s is blank. Nothing was saved.\n" % os.environ["AH_MD"])
    sys.exit(2)
title = os.environ.get("AH_TITLE", "").strip()
title_source = "--title"
if not title:
    m = re.search(r'(?m)^#\s+(.+?)\s*$', content)
    if m:
        title = m.group(1).strip()
        title_source = "H1 in markdown"
    else:
        title = os.environ["AH_SLUG"]
        title_source = "slug (fallback)"

want_slug = os.environ["AH_SLUG"]
derived   = slugify(title)
if derived != want_slug:
    sys.stderr.write(
        "error: slug/title mismatch.\n"
        f"  passed slug:        {want_slug!r}\n"
        f"  title ({title_source}): {title!r}\n"
        f"  slugify(title) →    {derived!r}\n"
        "The server derives slugs from titles and ignores the body slug\n"
        "field. Either pass --title with a slug-compatible value, change\n"
        "the H1 in the markdown, or choose a matching slug.\n"
    )
    sys.exit(2)

payload = {
    "title":     title,
    "content":   content,
    "category":  os.environ["AH_CAT"],
}
if os.environ["AH_BY"]:
    payload["updatedBy"] = os.environ["AH_BY"]
print(json.dumps(payload))
PY
)"

status=0
prepared="$(ah_wiki_prepare_save "$slug" "$body" "$base_version")" || status=$?
case "$status" in
  0)
    printf '%s' "$prepared" |
      ah_api PUT "/api/projects/$PROJECT_ID/wiki/$slug" --data-binary @-
    ;;
  44)
    if [[ -n "$base_version" ]]; then
      echo "error: there is no wiki page '$slug' to base version $base_version on. Nothing was saved." >&2
      exit 22
    fi
    printf '%s' "$body" | ah_api POST "/api/projects/$PROJECT_ID/wiki" --data-binary @-
    ;;
  *) exit "$status" ;;
esac
