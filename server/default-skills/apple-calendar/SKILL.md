---
name: apple-calendar
description: >-
  Read and write Apple Calendar on the user's Mac through osascript (JXA):
  list every calendar the Calendar app shows (iCloud, Google, Exchange, local,
  subscribed), list events in a time range, create and update events, and
  delete an event after the human approves. TRIGGER when the user, in the
  Agent Hub desktop app on macOS, mentions "Apple Calendar", "Calendar app",
  "iCal", "my calendar on my Mac", or asks what is on their calendar or to
  schedule, move or cancel something when no Agent Hub Google connection is
  meant. DO NOT TRIGGER when the user asks for their Google Calendar through
  Agent Hub's Google connection (use the google skill), on Outlook web,
  Calendly, or cron/scheduling of code; and not outside the macOS desktop app.
category: integration
version: 1.0.0
keep-coding-instructions: true
platforms: [darwin]
local-only: true
---

# Apple Calendar

Drive the Calendar app on the human's Mac with `scripts/apple-calendar.sh`
(run it by its path under this skill's directory). It talks to Calendar through
`osascript -l JavaScript`; every command prints JSON. It only works in the
Agent Hub desktop app on macOS and exits 2 anywhere else.

## Access

Access is granted per app. The human turns it on under **Settings > Account >
Connections** in the desktop app with **Check access**, which makes macOS ask
once whether Agent Hub may control Calendar. If a command exits **3** ("Agent
Hub is not allowed to control Calendar"), the human denied it earlier: tell
them to open **System Settings > Privacy & Security > Automation**, find Agent
Hub, turn on Calendar, and try again. Do not retry in a loop. Exit **4** means
the Calendar app could not be reached.

## Commands

```bash
scripts/apple-calendar.sh calendars                       # [{name,writable,description,id}]
scripts/apple-calendar.sh events --from 2026-06-30 --to 2026-07-01 [--calendar NAME]
scripts/apple-calendar.sh create --calendar Work --title "Launch review" \
    --start 2026-06-30T10:00:00-07:00 --end 2026-06-30T11:00:00-07:00 \
    [--location "Room 4"] [--notes "Agenda: ..."] [--all-day]
scripts/apple-calendar.sh update <eventUid> [--calendar NAME] [--title T] [--start ISO] [--end ISO] \
    [--location T] [--notes T]
scripts/apple-calendar.sh delete <eventUid> [--calendar NAME] --confirm   # after approval only
```

- Times are ISO 8601. With an offset or `Z` they are exact; without one
  (`2026-06-30T09:00`, or a bare date meaning midnight) they are the Mac's
  local time. Output times are UTC ISO strings. A date or time that does
  not exist (Feb 30, month 13, 24:00, a local time skipped by daylight
  saving) is refused before anything changes; an update that would end
  before it starts is refused too.
- `events` returns events overlapping the range, sorted by start, with the
  `uid` to pass to `update` and `delete`. Passing `--calendar` makes lookups
  faster and avoids touching unrelated calendars.
- Only calendars with `"writable": true` accept create, update and delete;
  subscribed and holiday calendars are read-only.
- Recurring events appear once, at their first occurrence, and update or
  delete act on the whole series. Say so before changing one.
- For "my wife's calendar" style requests, run `calendars` and pick the
  shared calendar by name.

## Deleting needs the human's OK

`delete` refuses without `--confirm`. Before passing it, ask the human with the
approval ReAct tool (a naked tag, not inside a code fence):

    <agenthub:react>{"actions":[{"tool":"approval","op":"request","action":"delete","target":"Apple Calendar: <event title> (<start>)","details":"Delete <event title> from calendar <calendar>."}]}</agenthub:react>

Run `delete <eventUid> --confirm` only after the answer is Allow (once or
always). On Deny, a timeout or a cancel, do not delete. Never answer the
approval yourself.

## Guardrails

- Creating or moving an event on a shared calendar is visible to others.
  Confirm the calendar, day and time with the human unless they already gave
  them exactly.
