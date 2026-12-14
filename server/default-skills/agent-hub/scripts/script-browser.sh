#!/usr/bin/env bash
# scripts/script-browser.sh — print this session's script browser address.
#
# The script browser is a Chromium the Hub runs for this session. Connect your
# Playwright scripts to it instead of launching a private headless one, and
# the human watches them live in the Agent browser pane:
#
#   CDP_URL="$(script-browser.sh)" node repro.js
#   // repro.js
#   const browser = await chromium.connectOverCDP(process.env.CDP_URL);
#   const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
#   const page = await context.newPage();
#   ...
#   await browser.close(); // disconnects; the Hub keeps the browser for the next run
#
# Starts the browser on first use; later calls return the running one. It
# closes after the Hub's browser idle timeout.
#
# Usage:
#   script-browser.sh          Print the DevTools URL (http://127.0.0.1:<port>).
#   script-browser.sh --json   Print the full response ({cdpUrl, started}).
#
# Exits non-zero when the Hub cannot start Chromium; fall back to
# chromium.launch() then.

set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./ah-api.sh
source "$DIR/ah-api.sh"

case "${1:-}" in
  -h | --help)
    sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
esac

if [[ -z "${AGENT_HUB_SESSION_ID:-}" ]]; then
  echo "error: AGENT_HUB_SESSION_ID is not set (are you running inside an Agent Hub session?)" >&2
  exit 2
fi

body="$(ah_api POST "/api/sessions/${AGENT_HUB_SESSION_ID}/script-browser")"
if [[ "${1:-}" == "--json" ]]; then
  printf '%s\n' "$body"
  exit 0
fi
printf '%s' "$body" | node -e '
let s = "";
process.stdin.on("data", (c) => (s += c)).on("end", () => {
  const url = JSON.parse(s).cdpUrl;
  if (typeof url !== "string" || !url) {
    console.error("error: no cdpUrl in response: " + s);
    process.exit(1);
  }
  console.log(url);
});
'
