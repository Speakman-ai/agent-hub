#!/bin/sh
# Stand-in for the claude / cursor-agent / codex / gemini CLIs on the E2E servers.
# It never calls a model: it answers `--version`, reads the prompt and replays one
# canned stream-json turn.
for a in "$@"; do
  if [ "$a" = "--version" ] || [ "$a" = "-v" ]; then
    echo "0.0.0-e2e (fake agent CLI)"
    exit 0
  fi
done

cat >/dev/null 2>&1
reply="E2E fake agent: task received."

printf '%s\n' '{"type":"system","subtype":"init","session_id":"e2e-fake-cli"}'
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"%s"}]}}\n' "$reply"
printf '{"type":"result","subtype":"success","is_error":false,"result":"%s","session_id":"e2e-fake-cli"}\n' "$reply"
exit 0
