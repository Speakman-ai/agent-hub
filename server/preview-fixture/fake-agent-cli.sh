#!/bin/sh
# Stand-in for the Claude Code CLI in the session preview, which has no AI account.
# It speaks Claude stream-json only, so the preview points CLAUDE_BIN here and
# nothing else. It never calls a model: it answers --version, drains the prompt and streams
# one canned stream-json reply a few words at a time, so a chat turn in the
# preview renders the way a real one does.
for a in "$@"; do
  if [ "$a" = "--version" ] || [ "$a" = "-v" ]; then
    echo "0.0.0-preview (stand-in agent CLI)"
    exit 0
  fi
done
cat >/dev/null 2>&1 || true

sid="preview-fixture-cli"
printf '{"type":"system","subtype":"init","session_id":"%s"}\n' "$sid"
reply=""
for word in This is the preview stand-in agent. It streams a canned reply so chat works without an AI account. Real replies need a real CLI and account.; do
  chunk="$word "
  reply="$reply$chunk"
  printf '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"%s"}}}\n' "$chunk"
  sleep 0.05
done
reply="${reply% }"
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"%s"}]}}\n' "$reply"
printf '{"type":"result","subtype":"success","is_error":false,"result":"%s","session_id":"%s"}\n' "$reply" "$sid"
exit 0
