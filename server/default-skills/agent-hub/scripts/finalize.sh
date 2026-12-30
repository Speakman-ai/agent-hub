#!/usr/bin/env bash
# scripts/finalize.sh — read Finalize Code Changes run state + CI step logs.
#
# WHY THIS EXISTS: a spawned agent has NO access to the web "session strip",
# so when a Finalize step fails you cannot "look at the screen". The §7 fix
# dispatch only embeds a truncated tail of the ONE step the orchestrator
# picked. Use this wrapper to pull the real, full output of any/every failed
# step from the Finalize REST API.
#
# Subcommands:
#   latest                       Latest run for THIS session + per-step state
#                                table (index, state, exit code, job, name).
#   failed [runId]               Dump full log lines for EVERY failed/errored
#                                step of the latest run (or a given runId if it
#                                is the latest). The common case.
#   output <stepIndex> [runId]   Full log lines for one step. runId defaults
#                                to the latest run for this session.
#   qa [dir]                     QA results of the latest run: each case with
#                                what QA did, expected and saw, or why the app
#                                did not start. Saves the screenshots to <dir>
#                                (default: a folder under the temp dir).
#   raw                          Raw JSON of the latest-run endpoint.
#   readiness <sessionId>        Whether Finalize may start for that session now,
#                                with every blocker. Exit 3 when not ready.
#   start <sessionId> [--mode full|checks|review]
#                                Read readiness, refuse (exit 3) unless ready,
#                                then start Finalize on that session. Works on any
#                                session the caller owns, not only this one.
#
# Env (resolved by _common.sh / ah-api.sh):
#   AGENT_HUB_SESSION_ID   required — the session whose run you are reading.
#   PROJECT_ID             required for `output` / `failed` (project-scoped
#                          step-output endpoint).
#
# Desktop-run sessions: the run lives on the Hub that owns the session. The
# desktop app's server forwards these reads there, so the output is the Hub's
# run, not the empty local state.
#
# Endpoints wrapped:
#   GET /api/sessions/:sessionId/finalize-runs/latest
#   GET /api/projects/:projectId/finalize/:runId/steps/:stepIndex/output
#   GET /api/sessions/:sessionId/finalize-qa
#   GET /api/sessions/:sessionId/finalize-qa/:qaRunId/screenshots/:artifactId
#   GET /api/sessions/:sessionId/finalize-readiness
#   POST /api/projects/:projectId/sessions/:sessionId/finalize

set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./_common.sh
source "$DIR/_common.sh"

_need_python() {
  command -v python3 >/dev/null 2>&1 || usage_die \
    "error: finalize.sh needs python3 to parse JSON responses."
}

# Fetch the latest-run JSON for this session (raw, to stdout).
_latest_json() {
  require_var AGENT_HUB_SESSION_ID
  hub_api GET "/api/sessions/$AGENT_HUB_SESSION_ID/finalize-runs/latest"
}

_json_tmp() {
  mktemp "${TMPDIR:-/tmp}/agenthub-finalize.XXXXXX"
}

# Echo the latest run id for this session (empty if no run yet).
_latest_run_id() {
  _need_python
  local tmp
  tmp="$(_json_tmp)"
  trap 'rm -f "$tmp"' RETURN
  _latest_json > "$tmp"
  python3 - "$tmp" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f)
run = d.get("run") or {}
sys.stdout.write(run.get("id") or "")
PY
  rm -f "$tmp"
  trap - RETURN
}

# Print log lines for one step of a run. Args: <runId> <stepIndex>.
_print_step_output() {
  local runid="$1" step="$2"
  require_var PROJECT_ID
  local tmp
  tmp="$(_json_tmp)"
  trap 'rm -f "$tmp"' RETURN
  hub_api GET "/api/projects/$PROJECT_ID/finalize/$runid/steps/$step/output" > "$tmp"
  python3 - "$tmp" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f)
lines = d.get("lines") or []
if not lines:
    sys.stderr.write("(no captured output for this step)\n")
for ln in lines:
    prefix = "E " if ln.get("stream") == "stderr" else "  "
    sys.stdout.write(prefix + (ln.get("text") or "") + "\n")
PY
  rm -f "$tmp"
  trap - RETURN
}

_print_latest() {
  _need_python
  local tmp
  tmp="$(_json_tmp)"
  trap 'rm -f "$tmp"' RETURN
  _latest_json > "$tmp"
  python3 - "$tmp" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f)
run = d.get("run")
steps = d.get("steps") or []
if not run:
    print("No Finalize run for this session yet.")
    sys.exit(0)
head = (run.get("head_sha") or "")[:9]
print(f'run {run.get("id")}  status={run.get("status")}  phase={run.get("phase")}  head={head}')
if d.get("stale"):
    cur = (d.get("currentHeadSha") or "")[:9]
    print()
    print(f'!! STALE: this run was for head {head}, but the worktree HEAD is now {cur}.')
    print('   These results predate your latest commit(s). Do NOT treat them as the')
    print('   current state — trigger a fresh Finalize run and re-read, rather than')
    print('   re-fixing against this stale output.')
    print()
print(f'{"idx":>3}  {"state":<8} {"exit":>4}  {"job":<14} name')
for s in steps:
    ec = s.get("exitCode")
    ec = "-" if ec is None else str(ec)
    job = s.get("jobId") or "-"
    print(f'{s.get("index"):>3}  {s.get("state"):<8} {ec:>4}  {job:<14} {s.get("name")}')
failed = [s for s in steps if s.get("state") in ("failed", "error")]
if failed:
    idxs = ",".join(str(s.get("index")) for s in failed)
    print()
    print(f"{len(failed)} failed step(s): index {idxs}")
    print("Run: finalize.sh failed   (full logs for every failed step)")
    print("  or finalize.sh output <stepIndex>")
PY
  rm -f "$tmp"
  trap - RETURN
}

_failed_run_id() {
  local latest_file="$1"
  python3 - "$latest_file" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f)
print((d.get("run") or {}).get("id") or "")
PY
}

_failed_step_indexes() {
  local latest_file="$1"
  python3 - "$latest_file" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f)
for s in (d.get("steps") or []):
    if s.get("state") in ("failed", "error"):
        print(s.get("index"))
PY
}

# Print a QA results JSON file as text, saving screenshots to <dir>.
# Args: <results.json> <dir>.
_print_qa() {
  local results="$1" dir="$2" list
  list="$(_json_tmp)"
  trap 'rm -f "$list"' RETURN
  # File names are made up here, never taken from the results.
  python3 - "$results" "$dir" "$list" <<'PY'
import json, os, sys
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f)
out, downloads = sys.argv[2], []
if not d.get("runId"):
    print("No Finalize run for this session yet.")
    sys.exit(0)
r = d.get("report") or {}
o = r.get("outcome")
if not o:
    print(f'run {d["runId"]}: this project has no Finalize QA.')
    sys.exit(0)
print(f'run {d["runId"]}  status={d.get("runStatus")}  qa={o.get("status")}  commit={(o.get("headSha") or "")[:12]}')
if o.get("reason"):
    print(o["reason"])
print('Lines starting with ">" are quoted from the QA agent, the app or its log.')

def quoted(label, text):
    lines = text if isinstance(text, list) else (text or "").strip().splitlines()
    if lines:
        print(label + ":")
        for ln in lines:
            print("> " + ln)

boot = r.get("boot")
if boot:
    print("\nThe app did not start, so no case ran.")
    quoted("Failing step", [boot["step"]] if boot.get("step") else [])
    quoted("Error", boot.get("detail"))
    quoted("Likely cause (from the log)", boot.get("excerpt"))
    quoted("Last lines of the log", boot.get("tail"))
cases = r.get("cases") or []
if cases and r.get("testedHeadSha") != o.get("headSha"):
    print(f'These results are from commit {(r.get("testedHeadSha") or "")[:12]}.')
EXT = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif"}
for c in cases:
    title = " ".join((c.get("title") or "").split())
    result = c.get("result")
    print(f'\n=== Case {c["number"]}: {title}: {(result or "not tested").replace("_", " ")}')
    if c.get("origin") == "approved":
        print("Approved before the build.")
    if result not in ("passed", "withdrawn"):
        quoted("Steps", c.get("steps"))
        quoted("Expected", c.get("expected"))
    dispute = c.get("dispute")
    if dispute:
        quoted("QA had reported", dispute.get("finding"))
        quoted("Disputed by the agent", dispute.get("reason"))
    for k, a in enumerate(c.get("attempts") or [], 1):
        verdict = a.get("verdict")
        print(f'Attempt {k}: {(verdict or "not tested").replace("_", " ")}')
        quoted("Missing test data", a.get("missingData"))
        quoted("Actual", a.get("actual"))
        quoted("QA notes", a.get("notes"))
        if verdict in ("fail", "needs_change"):
            e = a.get("evidence")
            if e:
                quoted("Console errors during this case", e["consoleErrors"] or ["(none)"])
                quoted("Failed requests during this case", e["failedRequests"] or ["(none)"])
            else:
                print("Console errors and failed requests: not recorded")
        for n, s in enumerate(a.get("screenshots") or [], 1):
            ext = EXT.get(s.get("contentType"))
            if ext:
                path = os.path.join(out, a["qaRunId"][:8], f'case-{c["number"]}-{n}.{ext}')
                downloads.append(f'{a["qaRunId"]}/screenshots/{s["id"]}\t{path}')
                print(f"Screenshot: {path}")
with open(sys.argv[3], "w", encoding="utf-8") as f:
    f.write("".join(x + "\n" for x in downloads))
PY
  local path file
  while IFS=$'\t' read -r path file; do
    mkdir -p "$(dirname "$file")"
    if ! hub_api GET "/api/sessions/$AGENT_HUB_SESSION_ID/finalize-qa/$path" > "$file"; then
      rm -f "$file"
      echo "could not download $file" >&2
    fi
  done < "$list"
  rm -f "$list"
  trap - RETURN
}

# Session ids go into the URL path; refuse anything that could change it.
_check_sid() {
  [[ "$1" =~ ^[A-Za-z0-9._:-]+$ ]] || usage_die "invalid session id: $1"
}

# Print a readiness JSON file as text. Exit status 0 when ready, 3 when not.
# With a second argument, also print `projectId=<id>` last for the caller.
_print_readiness() {
  python3 - "$@" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f)
print(f'session {d.get("sessionId")}  project={d.get("projectId")}  branch={d.get("branch")}  base={d.get("baseBranch")}')
print(f'level={d.get("finalizeAutomation")}  turnRunning={d.get("turnRunning")}  latestRun={(d.get("latestRun") or {}).get("status")}')
if d.get("ready"):
    print("READY: Finalize may start.")
else:
    print("NOT READY:")
    for b in d.get("blockers") or []:
        print(f'  - {b.get("code")}: {b.get("message")}')
if len(sys.argv) > 2:
    print(f'projectId={d.get("projectId") or ""}')
sys.exit(0 if d.get("ready") else 3)
PY
}

cmd="${1:-help}"
shift || true

case "$cmd" in
  latest)
    _print_latest
    ;;

  failed)
    _need_python
    runid="${1:-}"
    latest_file="$(_json_tmp)"
    trap 'rm -f "$latest_file"' EXIT
    _latest_json > "$latest_file"
    if [[ -z "$runid" ]]; then
      runid="$(_failed_run_id "$latest_file")"
    fi
    [[ -n "$runid" ]] || usage_die "No Finalize run for this session yet."
    # Indexes of failed/errored steps on the latest run.
    mapfile -t failed_idxs < <(_failed_step_indexes "$latest_file")
    if [[ ${#failed_idxs[@]} -eq 0 ]]; then
      echo "No failed steps on the latest run ($runid)."
      exit 0
    fi
    for idx in ${failed_idxs[@]+"${failed_idxs[@]}"}; do
      echo "──────────────────────────────────────────────────────────"
      echo "FAILED step #$idx  (run $runid)"
      echo "──────────────────────────────────────────────────────────"
      _print_step_output "$runid" "$idx"
      echo
    done
    rm -f "$latest_file"
    trap - EXIT
    ;;

  output)
    step="${1:-}"
    [[ -n "$step" ]] || usage_die "usage: finalize.sh output <stepIndex> [runId]"
    case "$step" in
      ''|*[!0-9]*) usage_die "stepIndex must be a positive integer" ;;
    esac
    runid="${2:-}"
    if [[ -z "$runid" ]]; then
      runid="$(_latest_run_id)"
      [[ -n "$runid" ]] || usage_die "No Finalize run for this session yet."
    fi
    _print_step_output "$runid" "$step"
    ;;

  qa)
    _need_python
    require_var AGENT_HUB_SESSION_ID
    # Outside the worktree by default, so the images are never committed.
    dir="${1:-${TMPDIR:-/tmp}/finalize-qa-$AGENT_HUB_SESSION_ID}"
    tmp="$(_json_tmp)"
    trap 'rm -f "$tmp"' EXIT
    hub_api GET "/api/sessions/$AGENT_HUB_SESSION_ID/finalize-qa" > "$tmp"
    _print_qa "$tmp" "$dir"
    ;;

  raw)
    _latest_json
    ;;

  readiness)
    _need_python
    sid="${1:-}"
    [[ -n "$sid" ]] || usage_die "usage: finalize.sh readiness <sessionId>"
    _check_sid "$sid"
    tmp="$(_json_tmp)"
    trap 'rm -f "$tmp"' EXIT
    hub_api GET "/api/sessions/$sid/finalize-readiness" > "$tmp"
    _print_readiness "$tmp"
    ;;

  start)
    _need_python
    sid="${1:-}"
    [[ -n "$sid" ]] || usage_die "usage: finalize.sh start <sessionId> [--mode full|checks|review]"
    _check_sid "$sid"
    shift
    mode="full"
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --mode) mode="${2:-}"; shift 2 || usage_die "--mode needs a value" ;;
        *) usage_die "unknown option: $1" ;;
      esac
    done
    case "$mode" in
      full|checks|review) ;;
      *) usage_die "--mode must be one of: full, checks, review" ;;
    esac
    tmp="$(_json_tmp)"
    trap 'rm -f "$tmp"' EXIT
    hub_api GET "/api/sessions/$sid/finalize-readiness" > "$tmp"
    set +e
    report="$(_print_readiness "$tmp" with-project)"
    ready=$?
    set -e
    printf '%s\n' "$report" | grep -v '^projectId='
    if [[ $ready -ne 0 ]]; then
      echo "Not starting Finalize." >&2
      exit 3
    fi
    project="$(printf '%s\n' "$report" | sed -n 's/^projectId=//p')"
    [[ -n "$project" ]] || usage_die "could not resolve the session's project"
    hub_api POST "/api/projects/$project/sessions/$sid/finalize" -d "{\"mode\":\"$mode\"}"
    echo
    ;;

  help|-h|--help|'')
    cat <<EOF
usage: finalize.sh <subcommand> [args]

  latest                      latest run for this session + per-step state table
  failed [runId]              full logs for EVERY failed step of the latest run
  output <stepIndex> [runId]  full logs for one step (runId defaults to latest)
  qa [dir]                    QA results of the latest run; saves the screenshots to
                              <dir> (default: a folder under the temp dir)
  raw                         raw JSON of the latest-run endpoint
  readiness <sessionId>       may Finalize start for that session? (exit 3 if not)
  start <sessionId> [--mode full|checks|review]
                              start Finalize on that session once it is ready

A spawned agent has no web session strip — this is how you read why a
Finalize step failed. latest/failed/output/qa/raw read AGENT_HUB_SESSION_ID;
output/failed also require PROJECT_ID. readiness/start take the session id.
EOF
    ;;

  *)
    usage_die "unknown subcommand: $cmd (try finalize.sh help)"
    ;;
esac
