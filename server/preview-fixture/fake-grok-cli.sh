#!/bin/sh
# Stand-in for the Grok CLI in the QA environment, which has no AI account. Like
# `fake-agent-cli.sh` it never calls a model. Every prompt gets one canned reply.
case "${1:-}" in
  --version | -v)
    echo "0.0.0-preview (stand-in Grok CLI)"
    exit 0
    ;;
  -p) ;;
  *) exit 0 ;;
esac
cat >/dev/null 2>&1 || true
printf '{"type":"text","data":"This is the preview stand-in for Grok. It answers with a canned reply so chat works without an AI account."}\n'
printf '{"type":"end","stopReason":"EndTurn"}\n'
