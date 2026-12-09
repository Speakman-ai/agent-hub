#!/usr/bin/env bash
# Backtest a proposed check pattern before shipping it.
#
# Usage: backtest-pattern.sh --pattern <ERE> [--path <pathspec>]... [-n N] [--base <ref>]
# <ERE> is POSIX extended regex: use [[:space:]] rather than \s.
#
# Reports:
#   - every match in the current tree, including untracked files that are
#     not ignored (your cleanup list), and
#   - every match in lines ADDED by the last N first-parent commits on <base>
#     (default origin/main, else HEAD). Read each history hit: one that is not
#     the mistake is a false positive and the pattern is too broad.
# The script never reports a scan it could not do:
#   exit 0  report complete
#   exit 2  usage error, or git could not run the scan (bad regex, pathspec)
#   exit 3  history incomplete: a shallow clone cut off the requested
#           commits. Deepen (git fetch --deepen=<N> origin) and rerun.
set -euo pipefail

pattern=""
paths=()
n=20
base=""

usage() {
  sed -n '2,15p' "$0" >&2
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pattern) pattern="${2:-}"; shift 2 ;;
    --path) paths+=("${2:-}"); shift 2 ;;
    -n) n="${2:-}"; shift 2 ;;
    --base) base="${2:-}"; shift 2 ;;
    -h | --help) usage ;;
    *) echo "backtest-pattern.sh: unknown argument: $1" >&2; usage ;;
  esac
done

[[ -n "$pattern" ]] || { echo "backtest-pattern.sh: --pattern is required" >&2; usage; }
[[ "$n" =~ ^[0-9]+$ ]] || { echo "backtest-pattern.sh: -n must be a number" >&2; usage; }
git rev-parse --git-dir >/dev/null 2>&1 || { echo "backtest-pattern.sh: not inside a git repository" >&2; exit 2; }

if [[ -z "$base" ]]; then
  if git rev-parse --verify -q origin/main >/dev/null; then base=origin/main; else base=HEAD; fi
fi
git rev-parse --verify -q "$base^{commit}" >/dev/null || { echo "backtest-pattern.sh: unknown ref: $base" >&2; exit 2; }

[[ ${#paths[@]} -gt 0 ]] || paths=(.)

echo "== Current tree (cleanup list) =="
# git grep exits 1 for "no match"; anything else means the scan did not run.
set +e
tree_hits=$(git grep --untracked -nE -e "$pattern" -- ${paths[@]+"${paths[@]}"})
grep_status=$?
set -e
if [[ $grep_status -gt 1 ]]; then
  echo "backtest-pattern.sh: git grep failed (exit $grep_status); the tree was not scanned" >&2
  exit 2
fi
tree_count=0
if [[ -n "$tree_hits" ]]; then
  echo "$tree_hits"
  tree_count=$(printf '%s\n' "$tree_hits" | wc -l | tr -d ' ')
fi
echo "tree hits: $tree_count"
echo

echo "== Lines added by the last $n first-parent commits on $base =="
history_count=0
commits_with_hits=0
scanned=0
listed=0
boundary=""
shallow_file=$(git rev-parse --git-path shallow)
empty_tree=$(git hash-object -t tree /dev/null)
while read -r sha; do
  [[ -n "$sha" ]] || continue
  listed=$((listed + 1))
  parent=$(git rev-parse -q --verify "$sha^" 2>/dev/null || true)
  if [[ -z "$parent" ]]; then
    if [[ -f "$shallow_file" ]] && grep -qxF "$sha" "$shallow_file"; then
      # Shallow boundary: the parent exists upstream but is not fetched, so
      # this commit's additions and everything older are unknown.
      boundary="$sha"
      break
    fi
    # Genuine root commit: every line it adds counts.
    parent="$empty_tree"
  fi
  scanned=$((scanned + 1))
  # Hunk-aware parse: a line is a file header only between hunks, so an added
  # line whose text starts with "++" is never mistaken for "+++ b/path".
  hits=$(git diff --no-color --no-ext-diff --unified=0 "$parent" "$sha" -- ${paths[@]+"${paths[@]}"} |
    BACKTEST_PATTERN="$pattern" awk '
      BEGIN { pat = ENVIRON["BACKTEST_PATTERN"] }
      function hunk(h,   m) {
        oldn = 1; newn = 1
        if (match(h, /-[0-9]+(,[0-9]+)?/)) { m = substr(h, RSTART + 1, RLENGTH - 1); oldn = (index(m, ",") ? substr(m, index(m, ",") + 1) : 1) + 0 }
        if (match(h, /\+[0-9]+(,[0-9]+)?/)) { m = substr(h, RSTART + 1, RLENGTH - 1); line = (index(m, ",") ? substr(m, 1, index(m, ",") - 1) : m) + 0; newn = (index(m, ",") ? substr(m, index(m, ",") + 1) : 1) + 0 }
      }
      oldn > 0 || newn > 0 {
        c = substr($0, 1, 1)
        if (c == "+") { text = substr($0, 2); if (text ~ pat) print file ":" line ": " text; line++; newn-- }
        else if (c == "-") { oldn-- }
        else if (c == " ") { line++; oldn--; newn-- }
        next
      }
      /^\+\+\+ / { file = substr($0, 5); sub(/^b\//, "", file); sub(/\t.*$/, "", file); next }
      /^@@ / { hunk($0); next }
    ')
  if [[ -n "$hits" ]]; then
    commits_with_hits=$((commits_with_hits + 1))
    echo "$(git log -1 --format='%h %s' "$sha")"
    printf '%s\n' "$hits" | sed 's/^/  /'
    history_count=$((history_count + $(printf '%s\n' "$hits" | wc -l | tr -d ' ')))
  fi
done < <(git log --first-parent -n "$n" --format=%H "$base")
echo "history hits: $history_count in $commits_with_hits of $scanned commits"
if [[ -n "$boundary" ]]; then
  echo "history: INCOMPLETE (shallow clone stops at $(git rev-parse --short "$boundary"); scanned $scanned of $n requested commits)"
  echo "backtest-pattern.sh: history is shallow; run 'git fetch --deepen=$n origin' (or --unshallow) and rerun before calling the backtest done" >&2
  exit 3
fi
if [[ $listed -lt $n ]]; then
  echo "history: complete (the branch has only $listed commits)"
else
  echo "history: complete"
fi
