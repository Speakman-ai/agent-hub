#!/bin/sh
# Stand-in for the Codex CLI in the QA environment, which has no AI account. Like
# `fake-agent-cli.sh` it never calls a model. It answers a prompt with one canned
# reply, a Finalize review with an approval, and a message with "reach the Codex
# limit" with a usage limit error. In the samples of engine-limits.ts a fix turn
# commits the fix.
case "${1:-}" in
  --version | -v)
    echo "codex-cli 0.0.0-preview (stand-in)"
    exit 0
    ;;
  exec) ;;
  *) exit 0 ;;
esac
prompt="$(cat)"

printf '{"type":"thread.started","thread_id":"%s"}\n' "$(cat /proc/sys/kernel/random/uuid)"
case "$prompt" in
  *"reach the Codex limit"*)
    printf '{"type":"turn.failed","error":{"message":"You have hit your usage limit. Try again later."}}\n'
    exit 1
    ;;
esac

text="This is the preview stand-in for Codex. It answers with a canned reply so chat works without an AI account."
case "$prompt" in
  *"<agenthub:review-verdict>"*)
    text='The change does what it says. <agenthub:review-verdict>{\"verdict\":\"approved\",\"threads\":[]}</agenthub:review-verdict>'
    ;;
  *"[Agent Hub auto-recovery]"*)
    if [ -f docs/high-water.md ]; then
      printf '\nThe alert names the harbor.\n' >>docs/high-water.md
      git add -- docs/high-water.md
      git -c user.name="Engine Limits Dev" -c user.email=dev@agent-hub.invalid \
        commit --quiet -m "Name the harbor in the alert" >/dev/null 2>&1
      text="I finished the fix and committed it."
    fi
    ;;
esac
printf '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"%s"}}\n' "$text"
printf '{"type":"turn.completed","usage":{"input_tokens":700,"cached_input_tokens":0,"output_tokens":40}}\n'
