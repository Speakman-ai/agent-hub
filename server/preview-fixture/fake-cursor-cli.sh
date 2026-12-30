#!/bin/sh
# Stand-in for the Cursor CLI in the QA environment, which has no AI account. Like
# `fake-agent-cli.sh` it never calls a model. It answers the login check,
# `create-chat` and a prompt with one canned reply.
#
# Every run reports the same tokens and no cost, as Cursor does. In the project
# "Self-running (Cursor, no output count)" the output count is left out.
case "${1:-}" in
  --version | -v)
    echo "0.0.0-preview (stand-in Cursor CLI)"
    exit 0
    ;;
  status)
    # Only an account with a stored key is signed in (self-running.ts stores the Owner's).
    if [ -n "${CURSOR_API_KEY:-}" ]; then
      echo '{"isAuthenticated":true}'
    else
      echo '{"isAuthenticated":false}'
    fi
    exit 0
    ;;
  create-chat)
    cat /proc/sys/kernel/random/uuid
    exit 0
    ;;
esac

text="This is the preview stand-in for Cursor. It streams a canned reply so chat works without an AI account."

case " $* " in
  *" --output-format stream-json "*) ;;
  *)
    printf '%s\n' "$text"
    exit 0
    ;;
esac

output=',"outputTokens":548'
case "$(pwd)" in
  *self-running-cursor-no-output*) output="" ;;
esac

sid="preview-fixture-cursor"
printf '{"type":"system","subtype":"init","session_id":"%s","model":"composer-2.5"}\n' "$sid"
case " $* " in
  *" --stream-partial-output "*)
    for word in $text; do
      printf '{"type":"assistant","timestamp_ms":%s000,"message":{"role":"assistant","content":[{"type":"text","text":"%s "}]},"session_id":"%s"}\n' "$(date +%s)" "$word" "$sid"
      sleep 0.05
    done
    ;;
esac
printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"%s"}]},"session_id":"%s"}\n' "$text" "$sid"
printf '{"type":"result","subtype":"success","duration_ms":5234,"duration_api_ms":5234,"is_error":false,"result":"%s","session_id":"%s","usage":{"inputTokens":7%s,"cacheReadTokens":147695,"cacheWriteTokens":39331}}\n' "$text" "$sid" "$output"
exit 0
