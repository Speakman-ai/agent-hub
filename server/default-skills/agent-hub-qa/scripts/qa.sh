#!/usr/bin/env bash
# qa.sh: report on a QA run, over
# /api/projects/$PROJECT_ID/qa/plans/<planId>/runs/<runId>. Prints the API's JSON
# response. The first message of the run names the plan, the run and its cases.
#
# Subcommands:
#   run get <planId> <runId>
#   run finish <planId> <runId>        (finish early; cases without a result fail the run)
#   result post <planId> <runId> --case <caseId> --verdict pass|fail|needs_change|blocked
#                        [--actual A] [--notes N] [--screenshot <artifactId>]...
#                        [--blocked-reason missing_test_data --missing-data D]
#                        [--blocked-reason login_refused|login_broken --account <accountId>
#                         [--account <accountId>]... [--all-remaining]]
#                        (with --verdict blocked. For login_refused, name
#                         every account that could do the case)
#   login <planId> <runId> --account <accountId> --result signed_in|refused|broken
#                        [--message M]   (report each account you try)
#   env list                    (test accounts; passwords masked)
#
# --actual / --notes / --missing-data / --message accept "@path" to read the
# value from a file, or "-" to read it from stdin.
#
# Environment: PROJECT_ID (required), AGENT_HUB_URL / API key via ah-api.sh.
# Exit codes: 0 ok, 2 bad invocation, other = curl / API error.

set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
source "$DIR/../../agent-hub/scripts/ah-api.sh"

usage() {
  sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
  echo "qa.sh: $*" >&2
  exit 2
}

need_value() {
  [[ $# -ge 2 && -n "$2" ]] || die "$1 needs a value"
}

# Text flags take a literal, "@file", or "-" (stdin).
read_text() {
  local v="$1"
  if [[ "$v" == "-" ]]; then
    cat
  elif [[ "$v" == @* ]]; then
    local f="${v#@}"
    [[ -f "$f" ]] || die "file not found: $f"
    [[ -r "$f" ]] || die "file not readable: $f"
    cat "$f" || die "could not read: $f"
  else
    printf '%s' "$v"
  fi
}

# JSON body builder: each call adds one key. Values go through jq --arg /
# --argjson so quotes and newlines are escaped correctly.
JQ_ARGS=()
JQ_FILTER='{}'
N=0
set_str() {
  JQ_ARGS+=(--arg "v$N" "$2")
  JQ_FILTER+=" | .$1 = \$v$N"
  N=$((N + 1))
}
set_json() {
  JQ_ARGS+=(--argjson "v$N" "$2")
  JQ_FILTER+=" | .$1 = \$v$N"
  N=$((N + 1))
}
# set_text KEY VALUE: like set_str, but VALUE goes through read_text. The read
# runs in a command substitution, where die only exits the subshell, so the
# status is checked here to stop before any request is sent.
set_text() {
  local text
  text="$(read_text "$2")" || exit 2
  set_str "$1" "$text"
}
body() {
  jq -cn ${JQ_ARGS[@]+"${JQ_ARGS[@]}"} "$JQ_FILTER"
}

valid_id() {
  [[ -n "$1" && "$1" != -* && "$1" =~ ^[A-Za-z0-9._:-]+$ ]] || die "invalid $2: '${1}'"
}

run_path() {
  printf '/api/projects/%s/qa/plans/%s/runs/%s' "$PROJECT_ID" "$1" "$2"
}

cmd_run() {
  local sub="${1:-}"
  shift || true
  valid_id "${1:-}" planId
  valid_id "${2:-}" runId
  local base
  base="$(run_path "$1" "$2")"
  case "$sub" in
    get) ah_api GET "$base" ;;
    begin) die "'run begin' was removed: a run is already running when its first message arrives" ;;
    finish) ah_api POST "$base/finish" ;;
    *) die "unknown run subcommand '${sub}' (get, finish)" ;;
  esac
}

cmd_result() {
  local sub="${1:-}"
  shift || true
  [[ "$sub" == "post" ]] || die "unknown result subcommand '${sub}' (post)"
  local plan="${1:-}" run="${2:-}"
  valid_id "$plan" planId
  valid_id "$run" runId
  shift 2
  local case_id="" verdict="" reason="" missing="" all="" accounts=() shots=() s
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == --all-remaining ]]; then
      all=1
      shift
      continue
    fi
    need_value "$@"
    case "$1" in
      --case) case_id="$2" ;;
      --verdict) verdict="$2" ;;
      --actual) set_text actual "$2" ;;
      --notes) set_text notes "$2" ;;
      --blocked-reason) reason="$2" ;;
      --account)
        valid_id "$2" "--account"
        accounts+=("$2")
        ;;
      --missing-data) missing="$(read_text "$2")" || exit 2 ;;
      --screenshot)
        IFS=',' read -r -a parts <<<"$2"
        for s in ${parts[@]+"${parts[@]}"}; do
          s="${s//[[:space:]]/}"
          [[ -z "$s" ]] && continue
          valid_id "$s" "screenshot artifact id"
          shots+=("$s")
        done
        ;;
      *) die "result post: unknown option $1" ;;
    esac
    shift 2
  done
  valid_id "$case_id" "--case"
  [[ "$verdict" =~ ^(pass|fail|needs_change|blocked)$ ]] ||
    die "--verdict must be pass, fail, needs_change, or blocked"
  if [[ -n "$reason" ]]; then
    [[ "$reason" =~ ^(missing_test_data|login_refused|login_broken)$ ]] ||
      die "--blocked-reason must be missing_test_data, login_refused, or login_broken"
    [[ "$verdict" == blocked ]] || die "--blocked-reason only goes with --verdict blocked"
    set_str blockedReason "$reason"
  fi
  if [[ "$reason" == login_* ]]; then
    valid_id "${accounts[0]:-}" "--account (the account you tried)"
    set_str accountId "${accounts[0]}"
    if [[ ${#accounts[@]} -gt 1 ]]; then
      [[ "$reason" == login_refused ]] || die "--account repeats only with --blocked-reason login_refused"
      set_json otherAccountIds "$(printf '%s\n' "${accounts[@]:1}" | jq -R . | jq -cs .)"
    fi
    [[ -z "$all" ]] || set_json allRemaining true
  elif [[ ${#accounts[@]} -gt 0 || -n "$all" ]]; then
    die "--account and --all-remaining need --blocked-reason login_refused or login_broken"
  fi
  if [[ "$reason" == missing_test_data ]]; then
    [[ "$missing" =~ [^[:space:]] ]] ||
      die "--blocked-reason missing_test_data needs --missing-data: which records, in what state, for which user"
    set_str missingData "$missing"
  elif [[ -n "$missing" ]]; then
    die "--missing-data needs --blocked-reason missing_test_data"
  fi
  set_str caseId "$case_id"
  set_str verdict "$verdict"
  if [[ ${#shots[@]} -gt 0 ]]; then
    set_json screenshotArtifactIds "$(printf '%s\n' ${shots[@]+"${shots[@]}"} | jq -R . | jq -cs .)"
  fi
  ah_api POST "$(run_path "$plan" "$run")/results" -d "$(body)"
}

cmd_login() {
  local plan="${1:-}" run="${2:-}"
  valid_id "$plan" planId
  valid_id "$run" runId
  shift 2
  local account="" result=""
  while [[ $# -gt 0 ]]; do
    need_value "$@"
    case "$1" in
      --account) account="$2" ;;
      --result) result="$2" ;;
      --message) set_text message "$2" ;;
      *) die "login: unknown option $1" ;;
    esac
    shift 2
  done
  valid_id "$account" "--account"
  [[ "$result" =~ ^(signed_in|refused|broken)$ ]] ||
    die "--result must be signed_in, refused, or broken"
  set_str accountId "$account"
  set_str result "$result"
  ah_api POST "$(run_path "$plan" "$run")/sign-ins" -d "$(body)"
}

group="${1:-help}"
shift || true
if [[ "$group" != help && "$group" != -h && "$group" != --help ]]; then
  command -v jq >/dev/null 2>&1 || die "jq is required"
  [[ -n "${PROJECT_ID:-}" ]] || die "PROJECT_ID must be set"
fi
case "$group" in
  plan | case)
    die "'qa.sh $group' was removed. Agent Hub writes the cases for each change Finalize tests, and the first message of a run lists them. Use 'run', 'result' and 'login' to report on that run."
    ;;
  run) cmd_run "$@" ;;
  result) cmd_result "$@" ;;
  login) cmd_login "$@" ;;
  env)
    [[ "${1:-}" == list ]] || die "usage: qa.sh env list"
    ah_api GET "/api/projects/$PROJECT_ID/qa/environments"
    ;;
  help | -h | --help) usage ;;
  *) die "unknown command '$group' (try qa.sh help)" ;;
esac
