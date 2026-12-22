#!/usr/bin/env bash
# slack.sh: the session owner's own Slack, through the Hub.
#
#   slack.sh workspaces
#   slack.sh conversations <workspace>
#   slack.sh mentions <workspace>
#   slack.sh messages <workspace> <channel> [--thread TS | --before TS]
#   slack.sh send <workspace> <channel> --text TEXT [--thread TS]
#   slack.sh drafts
#
# `send` saves a draft for the owner to approve. Requires jq.
set -euo pipefail

usage() { sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
die() {
  echo "slack: $*" >&2
  exit 2
}

command -v jq >/dev/null 2>&1 || die "jq is required."
AH_API="$(command -v ah-api.sh || true)"
[[ -n "$AH_API" ]] || AH_API="${AGENT_HUB_SKILLS_DIR:-$HOME/.agent-hub/skills/agent-hub}/scripts/ah-api.sh"
[[ -r "$AH_API" ]] || die "ah-api.sh from the agent-hub skill was not found."

enc() { jq -rn --arg v "$1" '$v|@uri'; }

cmd="${1:-}"
[[ $# -gt 0 ]] && shift
case "$cmd" in
  workspaces) exec "$AH_API" GET /api/me/slack/connections ;;
  drafts) exec "$AH_API" GET "/api/me/slack/drafts${AGENT_HUB_SESSION_ID:+?sessionId=$(enc "$AGENT_HUB_SESSION_ID")}" ;;
  conversations | mentions | messages | send) ;;
  -h | --help | help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac

[[ -n "${1:-}" ]] || die "$cmd needs a workspace id (see: slack.sh workspaces)."
base="/api/me/slack/connections/$(enc "$1")"
shift
case "$cmd" in
  conversations | mentions) exec "$AH_API" GET "$base/$cmd" ;;
esac

[[ -n "${1:-}" ]] || die "$cmd needs a channel id (see: slack.sh conversations)."
path="$base/conversations/$(enc "$1")/messages"
shift
text="" thread="" before=""
while [[ $# -gt 0 ]]; do
  [[ $# -ge 2 ]] || die "$1 needs a value."
  case "$1" in
    --text) text="$2" ;;
    --thread) thread="$2" ;;
    --before) before="$2" ;;
    *) die "unknown argument: $1" ;;
  esac
  shift 2
done

if [[ "$cmd" == messages ]]; then
  query=""
  [[ -n "$before" ]] && query="?before=$(enc "$before")"
  [[ -n "$thread" ]] && query="?threadTs=$(enc "$thread")"
  exec "$AH_API" GET "$path$query"
fi

[[ -n "$text" ]] || die "send needs --text."
jq -n --arg text "$text" --arg thread "$thread" \
  '{text: $text} + (if $thread == "" then {} else {threadTs: $thread} end)' |
  "$AH_API" POST "$path" --data-binary @-
echo "slack: NOT SENT YET. The reply is waiting for the session owner's approval. Do not resend it." >&2
