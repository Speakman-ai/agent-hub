#!/usr/bin/env bash
# scripts/_common.sh: shared helpers for the apple-calendar skill wrapper.
#
# Source, don't exec:
#
#     DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
#     source "$DIR/_common.sh"
#
# Exposes:
#   apple_require_macos                 exit 2 unless running on macOS
#   apple_jxa SOURCE [ARG...]           run SOURCE as JXA with ARGs as argv,
#                                       print its stdout, map failures to exits
#   apple_die CODE MESSAGE              print MESSAGE to stderr, exit CODE
#   apple_require_confirm VERB FLAG     exit 2 unless FLAG is 1 (--confirm given)
#   apple_require_value / apple_require_int FLAG VALUE   argument checks
#   apple_usage FILE                    print FILE's header comment as usage
#
# User values always travel as osascript argv (read by `function run(argv)`),
# never spliced into the script source, so quotes or code in a note body or
# subject cannot change what the script does.
#
# Exit codes: 1 script error, 2 usage or platform, 3 Automation permission
# denied, 4 Calendar not reachable.

set -euo pipefail

APPLE_SKILL="apple-calendar"
APPLE_APP="Calendar"

apple_die() {
  local code="$1"
  shift
  printf '%s\n' "$*" >&2
  exit "$code"
}

apple_require_macos() {
  if [[ "$(uname -s 2>/dev/null || true)" != "Darwin" ]]; then
    apple_die 2 "$APPLE_SKILL only works in the Agent Hub desktop app on macOS."
  fi
}

apple_require_confirm() {
  # apple_require_confirm VERB CONFIRMED
  if [[ "$2" != "1" ]]; then
    apple_die 2 "$APPLE_SKILL $1: refusing without --confirm. First ask the human with the approval ReAct tool (see SKILL.md) and pass --confirm only after they answer Allow."
  fi
}

apple_require_value() {
  # apple_require_value FLAG VALUE
  [[ -n "$2" ]] || apple_die 2 "$APPLE_SKILL: $1 is required."
}

apple_require_int() {
  # apple_require_int FLAG VALUE
  [[ "$2" =~ ^[0-9]+$ ]] || apple_die 2 "$APPLE_SKILL: $1 must be a whole number, got '$2'."
}

apple_map_error() {
  local err="$1"
  if [[ "$err" == *"-1743"* || "$err" == *"Not authorized to send Apple events"* ]]; then
    apple_die 3 "Agent Hub is not allowed to control $APPLE_APP. Open System Settings > Privacy & Security > Automation, find Agent Hub, and turn on $APPLE_APP. Then try again."
  fi
  if [[ "$err" == *"-600"* || "$err" == *"isn't running"* || "$err" == *"Application can't be found"* || "$err" == *"-10814"* ]]; then
    apple_die 4 "$APPLE_SKILL: could not reach the $APPLE_APP app. Make sure $APPLE_APP is installed and can open on this Mac, then try again. (osascript: $err)"
  fi
  # osascript wraps thrown errors as "execution error: Error: Error: msg (-2700)".
  local msg="$err"
  msg="${msg#*execution error: }"
  while [[ "$msg" == "Error: "* ]]; do msg="${msg#Error: }"; done
  msg="${msg% (-2700)}"
  apple_die 1 "$APPLE_SKILL: ${msg:-osascript failed with no message}"
}

apple_jxa() {
  local src="$1"
  shift
  command -v osascript >/dev/null 2>&1 ||
    apple_die 2 "$APPLE_SKILL: osascript was not found. It ships with macOS at /usr/bin/osascript; run this from the Agent Hub desktop app on a Mac."
  local errf out rc=0
  errf="$(mktemp "${TMPDIR:-/tmp}/apple-skill.XXXXXX")"
  out="$(printf '%s\n' "$src" | osascript -l JavaScript - "$@" 2>"$errf")" || rc=$?
  local err
  err="$(cat "$errf")"
  rm -f "$errf"
  if [[ "$rc" -ne 0 ]]; then
    apple_map_error "$err"
  fi
  printf '%s\n' "$out"
}

apple_usage() {
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$1"
}
