---
name: apple-notes
description: >-
  Read and write Apple Notes on the user's Mac through osascript (JXA): list
  folders and notes, search by title, read a note as plain text, create notes,
  append to or replace a note's body, move notes between folders, and delete
  a note after the human approves. TRIGGER when the user, in the Agent Hub
  desktop app on macOS, mentions "Apple Notes", "the Notes app", "my notes" or
  "a note on my Mac", or asks to jot something down, find a note, or file a
  note into a folder. DO NOT TRIGGER on Google Docs, Notion, Obsidian, Bear,
  Evernote, OneNote, markdown files in the repo, the project wiki, or kanban
  card notes; and not outside the macOS desktop app.
category: integration
version: 1.0.0
keep-coding-instructions: true
platforms: [darwin]
local-only: true
---

# Apple Notes

Drive the Notes app on the human's Mac with `scripts/apple-notes.sh` (run it
by its path under this skill's directory). It talks to Notes through
`osascript -l JavaScript`; every command prints JSON. It only works in the
Agent Hub desktop app on macOS and exits 2 anywhere else.

## Access

Access is granted per app. The human turns it on under **Settings > Account >
Connections** in the desktop app with **Check access**, which makes macOS ask
once whether Agent Hub may control Notes. If a command exits **3** ("Agent Hub
is not allowed to control Notes"), the human denied it earlier: tell them to
open **System Settings > Privacy & Security > Automation**, find Agent Hub,
turn on Notes, and try again. Do not retry in a loop. Exit **4** means the
Notes app could not be reached.

## Commands

```bash
scripts/apple-notes.sh folders                                   # [{id,name,account,notes}]
scripts/apple-notes.sh list    [--folder NAME] [--limit N]       # newest first, default 50
scripts/apple-notes.sh search  "quarterly plan" [--limit N]      # title contains text, default 20
scripts/apple-notes.sh read    <noteId>                          # {id,name,folder,created,modified,locked,body}
scripts/apple-notes.sh create  --title "Groceries" --body "Milk
Eggs" [--folder NAME]                                            # default folder when omitted
scripts/apple-notes.sh append  <noteId> --body "One more line"
scripts/apple-notes.sh replace <noteId> --body "New body" [--title "New title"]
scripts/apple-notes.sh move    <noteId> --folder NAME
scripts/apple-notes.sh delete  <noteId> --confirm                # after approval only
```

- Note ids look like `x-coredata://.../ICNote/p123`. Get them from `list` or
  `search`; never guess one. Folder names match the first folder with that
  name across accounts (`folders` shows which account each is in).
- Bodies are plain text; line breaks are kept. The title becomes the note's
  first line. `replace` keeps the current title unless `--title` is given.
- A locked (password protected) note cannot be read or changed. `read`,
  `append` and `replace` answer `{"id":…,"name":…,"locked":true,"error":"note is locked"}`
  (exit 0). Tell the human it is locked; do not try to unlock it.
- `list` skips Recently Deleted unless you name it with `--folder`.

## Deleting needs the human's OK

`delete` refuses without `--confirm`. Before passing it, ask the human with the
approval ReAct tool (a naked tag, not inside a code fence), naming the note:

    <agenthub:react>{"actions":[{"tool":"approval","op":"request","action":"delete","target":"Apple Notes: <note title>","details":"Delete the note <note title> from folder <folder>; it moves to Recently Deleted."}]}</agenthub:react>

Run `delete <noteId> --confirm` only after the answer is Allow (once or
always). On Deny, a timeout or a cancel, do not delete. Never answer the
approval yourself.

## Guardrails

- These are the human's personal notes. Read only what the task needs and do
  not paste whole notes into other places unless asked.
- Prefer `append` over `replace`; `replace` overwrites the body.
