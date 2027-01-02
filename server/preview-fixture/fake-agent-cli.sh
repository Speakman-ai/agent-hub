#!/bin/sh
# Stand-in for the Claude Code CLI in the session preview, which has no AI account.
# It speaks Claude stream-json only, so the preview points CLAUDE_BIN here and
# nothing else. It never calls a model: it answers --version, drains the prompt and streams
# one canned stream-json reply a few words at a time, so a chat turn in the
# preview renders the way a real one does.
#
# A few prompts get a scripted reply with Session forward cards instead, so the
# server's check of a posted card can be tried by hand: send one of the phrases
# in the last `case` below. When the Hub refuses a card it continues the turn
# with an observation naming it, and the first `case` answers that. "ask which key
# to use" gets a question. "write a question slowly" and its
# neighbours stop for a minute halfway through a block.
#
# Three phrases make a chat turn go wrong the way the real CLI can: "stop without a
# reply" exits cleanly with only a diagnostic line, "break off halfway" exits cleanly
# after a few words, and "reply with a diagnostic" prints that line beside its reply.
#
# Five more end a turn in an API error, the way the real CLI reports one: as its reply
# and as a failed result. "reach the usage limit", "send a prompt that is too long",
# "break the content policy", "send an invalid request" and "reach the limit with a
# long prompt". In the system prompt the first one counts too, for a Finalize review.
for a in "$@"; do
  if [ "$a" = "--version" ] || [ "$a" = "-v" ]; then
    echo "0.0.0-preview (stand-in agent CLI)"
    exit 0
  fi
done
cat >/dev/null 2>&1 || true

sid="preview-fixture-cli"
printf '{"type":"system","subtype":"init","session_id":"%s"}\n' "$sid"

# The prompt is the last argument. A resumed turn carries the observation there;
# a new conversation carries it in the system prompt file.
prompt=""
system=""
prev=""
for a in "$@"; do
  [ "$prev" = "--system-prompt-file" ] && system="$a"
  prev="$a"
  prompt="$a"
done
node "$(dirname "$0")/fake-browser-dialogs.mjs" "$prompt" && exit 0

refused=$(
  { printf '%s\n' "$prompt"; [ -f "$system" ] && cat "$system"; } |
    sed -n '/^## Session forward card refused/,/^Fix the cause/p'
)

# A resumed fix turn of the restart samples (restart-resumes.ts) commits its worktree.
case " $* " in
  *" --output-format stream-json "*)
    case "$prompt" in
      *"Commit the open changes of this sample"*)
        git add -A >/dev/null 2>&1
        git -c user.name="Tide Clock Dev" -c user.email=dev@agent-hub.invalid \
          commit --quiet -m "Address the review" >/dev/null 2>&1 || true
        ;;
    esac
    ;;
esac

# Only the chat turn: the title of the session is asked for in `json`.
diagnostic='[claude-code:unrecognized_model] {"model":"x","query_source":"sdk"}'
break_after=""
case " $* " in
  *" --output-format stream-json "*)
    case "$prompt" in
      *"stop without a reply"*)
        echo "$diagnostic" >&2
        exit 0
        ;;
      *"break off halfway"*) break_after=7 ;;
      *"reply with a diagnostic"*) echo "$diagnostic" >&2 ;;
    esac
    ;;
esac

api_error=""
case " $* " in
  *" --output-format stream-json "*)
    case "$prompt" in
      *"reach the usage limit"*) api_error="$("$(dirname "$0")/usage-limit-error.sh")" ;;
      *"send a prompt that is too long"*) api_error="API Error: 400 prompt is too long: 250000 tokens > 200000 maximum" ;;
      *"break the content policy"*) api_error="API Error: 400 Output blocked by content filtering policy" ;;
      *"send an invalid request"*) api_error="API Error: 400 messages.3.content: Input should be a valid list" ;;
      *"reach the limit with a long prompt"*) api_error="API Error: 400 You have reached your specified API usage limits, and the prompt is too long: 250000 tokens > 200000 maximum" ;;
      *) [ -f "$system" ] && grep -q "Sample: the reviewer will reach the usage limit" "$system" &&
        api_error="$("$(dirname "$0")/usage-limit-error.sh")" ;;
    esac
    ;;
esac
if [ -n "$api_error" ]; then
  printf '{"type":"assistant","message":{"content":[{"type":"text","text":"%s"}]}}\n' "$api_error"
  printf '{"type":"result","subtype":"success","is_error":true,"result":"%s","session_id":"%s","total_cost_usd":0}\n' "$api_error" "$sid"
  exit 1
fi

# Text below is spliced into JSON strings, so quotes and newlines are escaped.
# forward <agentId> <name> [cardId]
forward() {
  card=""
  [ -n "${3:-}" ] && card=",\\\"cardId\\\":\\\"$3\\\""
  printf '%s' "\\n\\n\`\`\`agenthub:forward\\n{\\\"projectId\\\":\\\"agent-hub\\\",\\\"agentId\\\":\\\"$1\\\",\\\"name\\\":\\\"$2\\\",\\\"summary\\\":\\\"Do a small task\\\",\\\"prompt\\\":\\\"Do a small task for $2.\\\",\\\"mode\\\":\\\"manual\\\"$card}\\n\`\`\`"
}
cases() {
  printf '%s' "Here are the cases. <agenthub:qa-cases>$1</agenthub:qa-cases>"
}
# record <kind> <rest of the setup record>
record() {
  printf '%s' "Nobody is here to answer, so I stop. <agenthub:setup-record>{\\\"kind\\\":\\\"$1\\\",\\\"outcome\\\":\\\"stopped\\\",$2}</agenthub:setup-record>"
}
# A reply with a block that stops halfway for a minute, to see what the chat shows
# meanwhile. slow <sentence> <fence info> <block body, @pause@ where it stops>
slow() {
  printf '%s\\n\\n```%s\\n' "$1" "$2"
  printf '%s' "$3" | sed 's/"/\\"/g'
  printf '%s' '\n```'
}
dev="agent-hub-dev"
nobody="no-such-agent"
# Fixture cards; forward-cards.test.ts checks these ids against the importer's.
epic_card="78b5cdf0-10ef-5749-879e-0a9315a9b27a"
other_card="85d96238-9411-5600-9450-3f29762d2735"

# The test data needs this epic's manager busy long enough to pause the project.
case "$prompt" in
  *"Finished while paused"*) sleep 5 ;;
esac

# A run with no cost counts as a fixed $2 toward a project's spend cap. This epic's
# project has a $5 cap that the test data needs to stay unreached.
cost=""
case "$prompt" in
  *"Free again after the spend cap"*) cost=',"total_cost_usd":0.01' ;;
esac

# The project "Self-running (long reply)" has a $5 cap too. There a long reply and
# its summary have a price, and every other run is free. Not all runs start in the
# project's folder, but the others name the message.
long_reply=""
case "$(pwd):$prompt" in
  *self-running-long-reply*:* | *"write a long reply"*)
    long_reply="other"
    cost=',"total_cost_usd":0'
    ;;
esac
if [ -n "$long_reply" ]; then
  case "$prompt" in
    "Summarize this conversation:"*)
      long_reply="summary"
      cost=',"total_cost_usd":3.5'
      ;;
    *"write a long reply"*)
      # Only a chat turn streams; the title of the session is asked for in `json`.
      case " $* " in
        *" --output-format stream-json "*)
          long_reply="turn"
          cost=',"total_cost_usd":1'
          ;;
      esac
      ;;
  esac
fi

# In the projects whose agent runs on Cursor, only its runs may count toward the
# cap. Claude Code names the session there too, in a folder of its own, so the
# title of a session that starts with "hello" is free in every project.
case "$(pwd)" in
  *self-running-cursor*) cost=',"total_cost_usd":0' ;;
esac
case " $* " in
  *" --output-format json "*)
    case "$prompt" in
      '<message>
hello'*) cost=',"total_cost_usd":0' ;;
    esac
    ;;
esac

text="This is the preview stand-in agent. It streams a canned reply so chat works without an AI account. Real replies need a real CLI and account."
if [ -n "$refused" ]; then
  case "$refused" in
    *'"First try"'*) text="Here is a corrected card.$(forward "$dev" "Corrected card")" ;;
    *'"Still wrong"'*) text="Trying again.$(forward "$nobody" "Still wrong")" ;;
    *'"Bad agent card"'*) text="That agent does not exist, so I cannot start the session." ;;
    *) text="That card cannot start, so I left it out." ;;
  esac
else
  case "$prompt" in
    # An unattended CI setup (unattended-setup.ts). The fixture repository is only a README.
    *"# Unattended setup of "*'`finalize-setup`'*)
      text="$(record finalize '\"reason\":\"no_test_command\",\"detail\":\"The repository has a README and no test script.\",\"decisions\":[{\"question\":\"Which CI config is there?\",\"decision\":\"None to keep\",\"why\":\"The repository has only a README.\",\"evidence\":[\"README.md\"],\"alternative\":null}]')"
      ;;
    # A product owner plans the next epic (product-owner.ts). The title run plans nothing.
    *"# Plan the next epic of "*"/product-owner/plan"*)
      case " $* " in
        *" --output-format stream-json "*)
          text="$(printf '%s' "$prompt" | node "$(dirname "$0")/fake-product-owner.mjs")"
          ;;
      esac
      ;;
    # An outreach agent writes drafts (outreach.ts). Its next turn gets the canned reply, which ends the run.
    "# Write outreach drafts for "*)
      case " $* " in
        *" --output-format stream-json "*)
          text="$(printf '%s' "$prompt" | node "$(dirname "$0")/fake-outreach.mjs")"
          ;;
      esac
      ;;
    # A question in a setup that is in Finalize (setup-in-finalize.ts).
    *"ask which key to use"*)
      text="I need a decision.\\n\\n\`\`\`agenthub:ask\\n{\\\"question\\\":\\\"Which key should CI use?\\\",\\\"header\\\":\\\"Key\\\",\\\"options\\\":[{\\\"label\\\":\\\"The shared key\\\",\\\"description\\\":\\\"Used by every project.\\\"},{\\\"label\\\":\\\"A new key\\\",\\\"description\\\":\\\"Only for this project.\\\"}]}\\n\`\`\`"
      ;;
    # The QA agent asked for acceptance cases (session-case-approval.ts). What it
    # answers depends on words in the card or the message.
    *"Draft acceptance cases for a change"*"cases cannot be drafted"* | *"Your answer could not be used"*)
      text="I could not work out how to check this."
      ;;
    *"Draft acceptance cases for a change"*"nothing to test here"*)
      text="$(cases '{\"nothingToTest\":\"Nobody can see this change in the app.\"}')"
      ;;
    *"Draft acceptance cases for a change"*)
      text="$(cases '{\"cases\":[{\"title\":\"The change shows on the page\",\"steps\":\"Open /shop and look at the page.\",\"expected\":\"The page shows what was asked for.\",\"covers\":\"The request\"}]}')"
      ;;
    *"write a question slowly"*)
      text="$(slow "I need a decision before I go on." agenthub:ask '{"question":"Which color should the button be?","header":"Color","options":[{"label":"Blue","description":"Matches the @pause@ header."},{"label":"Green","description":"Matches the logo."}]}')"
      ;;
    *"write a forward card slowly"*)
      text="$(slow "This card starts a session for the task." agenthub:forward '{"projectId":"agent-hub","agentId":"agent-hub-dev","name":"Slow card","summary":"Do a small task","prompt":"Do a small @pause@ task for the slow card.","mode":"manual"}')"
      ;;
    *"write a credential form slowly"*)
      text="$(slow "Please sign in so I can go on." agenthub:credential-request '{"requestId":"slow-login","service":"Acme Tracker","purpose":"Sign in to @pause@ read work orders.","fields":[{"key":"username","label":"Username","type":"username"},{"key":"password","label":"Password","type":"password"}]}')"
      ;;
    *"write a scheduled check slowly"*)
      text="$(slow "Here is the check you asked for." agenthub:poller '{"pollerId":"slow-check","task":"Check whether @pause@ new tickets are coming through.","intervalMinutes":30,"durationMinutes":120}')"
      ;;
    *"write a config example slowly"*)
      text="$(slow "Here is an example configuration." json '{ "port": 3000, "logLevel": "info", @pause@ "retries": 3 }')"
      ;;
    *"forward to unknown agent"*) text="Forwarding it.$(forward "$nobody" "Bad agent card")" ;;
    *"forward without card id"*) text="Forwarding it.$(forward "$dev" "No card id")" ;;
    *"forward a valid task"*) text="Forwarding it.$(forward "$dev" "Valid card")" ;;
    *"forward then correct"*) text="Forwarding it.$(forward "$nobody" "First try")" ;;
    *"forward one good one bad"*)
      text="Forwarding both.$(forward "$dev" "Good card")$(forward "$nobody" "Bad card")"
      ;;
    *"forward wrong ticket"*) text="Forwarding it.$(forward "$dev" "Wrong ticket" "$other_card")" ;;
    *"forward right ticket"*) text="Forwarding it.$(forward "$dev" "Right ticket" "$epic_card")" ;;
    *"always forward badly"*) text="Forwarding it.$(forward "$nobody" "Still wrong")" ;;
  esac
fi

case "$long_reply" in
  summary) text="The user asked for a long reply and got one." ;;
  turn)
    text="This is the long reply you asked for. The preview stand-in agent wrote it, so it says nothing about a real project. It goes on for a while because the Hub summarizes a chat turn only when its reply has more than three hundred characters. The summary is a second run of the agent, started after this reply is complete, and what it costs counts toward the daily model spend cap of the project."
    ;;
esac

# Only a chat turn streams; the title run for the same message must not wait.
pause=0
case " $* " in
  *" --output-format stream-json "*) pause="${FAKE_AGENT_PAUSE_SECONDS:-60}" ;;
esac

set -f
reply=""
for word in $text; do
  if [ "$word" = "@pause@" ]; then
    sleep "$pause"
    continue
  fi
  chunk="$word "
  reply="$reply$chunk"
  printf '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"%s"}}}\n' "$chunk"
  sleep 0.05
  if [ -n "$break_after" ]; then
    break_after=$((break_after - 1))
    [ "$break_after" -eq 0 ] && exit 0
  fi
done
reply="${reply% }"
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"%s"}]}}\n' "$reply"
printf '{"type":"result","subtype":"success","is_error":false,"result":"%s","session_id":"%s"%s}\n' "$reply" "$sid" "$cost"
exit 0
