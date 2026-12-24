#!/bin/sh
# Shared Finalize direct-ship gate for spawn PATH wrappers (git push, gh pr create).

# Called by each shim before it runs anything: _guard_enter <name> <real binary>
# Exits when running the "real" binary would only reach a guard again. A guard
# that calls a guard never ends, and the chain takes every process slot in the
# container. Uses shell builtins only, since it runs on every git call.
_guard_enter() {
  _real="$2"
  case "$_real" in
    */*) ;;
    *) _real=$(command -v "$_real") ;;
  esac
  if [ -f "${_real%/*}/_finalize-ship-gate.sh" ]; then
    echo "error: $1 guard: the configured real $1 ($2) is itself an Agent Hub guard. Refusing to call it, because it would loop forever." >&2
    exit 126
  fi
  # Hooks and scripts may nest guards a few levels. The cap stops loops the
  # check above cannot see, such as another wrapper that finds $1 on PATH.
  case "${AGENT_HUB_GUARD_DEPTH:-0}" in
    [0-7]) AGENT_HUB_GUARD_DEPTH=$((${AGENT_HUB_GUARD_DEPTH:-0} + 1)) ;;
    *)
      echo "error: $1 guard: nested ${AGENT_HUB_GUARD_DEPTH} levels deep, refusing to continue. Something named $1 on PATH is calling the guard back." >&2
      exit 126
      ;;
  esac
  export AGENT_HUB_GUARD_DEPTH
}

_finalize_direct_ship_gate() {
  _cmd_name="$1"
  # Both actions ship through Finalize, including updates to existing PRs.
  _action="${2:-gh_pr_create}"
  if [ -z "${AGENT_HUB_SESSION_ID:-}" ]; then
    return 0
  fi
  # No Guardrails session on a project that allows it (set by the Hub at spawn).
  if [ "${AGENT_HUB_NO_GUARDRAILS:-}" = "1" ]; then
    return 0
  fi
  if [ -z "${AGENT_HUB_URL:-}" ] || [ -z "${AGENT_HUB_API_KEY:-}" ]; then
    echo "error: ${_cmd_name} blocked: cannot verify shipping policy. Commit locally and use Finalize Code Changes." >&2
    return 2
  fi
  _resp=$(
    curl -sS -m 12 -H "x-api-key: $AGENT_HUB_API_KEY" \
      "$AGENT_HUB_URL/api/sessions/${AGENT_HUB_SESSION_ID}/finalize-ship-gate?action=${_action}" 2>/dev/null
  ) || {
    echo "error: ${_cmd_name} blocked: shipping policy lookup failed. Commit locally and use Finalize Code Changes." >&2
    return 2
  }
  _msg=$(printf '%s' "$_resp" | python3 -c "import json,sys; print(json.load(sys.stdin).get('message','Finalize ship gate blocked direct ship.'))" 2>/dev/null) \
    || _msg="Finalize ship gate blocked direct ship."
  cat >&2 <<GATE
error: ${_cmd_name} blocked: ${_msg}

Commit locally; the operator or session automation ships via **Finalize Code Changes**
and **Push** on the session, even without a CI config.

Gate API: GET $AGENT_HUB_URL/api/sessions/$AGENT_HUB_SESSION_ID/finalize-ship-gate
GATE
  return 2
}
