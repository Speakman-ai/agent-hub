---
name: agent-hub-kanban
description: >-
  Agent Hub kanban board operations — list, create, move, update, and comment
  on cards; manage epics and card blockers. Covers the project→board hierarchy,
  the To Do → In Progress → Done column contract, autonomous-assignment
  rules, the Done-state contract, and card↔PR linkage. TRIGGER only on Agent
  Hub kanban signals: the words "kanban", "board", "card", "epic", "blocker";
  the column names "To Do", "In Progress", "Review", "Done" in an Agent Hub
  context; URLs under /api/projects/<slug>/board/; or the wrappers
  scripts/board.sh, scripts/epics.sh, scripts/kanban-*.sh. DO NOT TRIGGER on
  third-party trackers (Linear, Jira, Trello, Asana, GitHub Projects,
  ClickUp, Notion boards) — those each have their own skill. DO NOT TRIGGER
  on generic project-management questions with no Agent Hub board in view.
category: platform
version: 1.0.0
keep-coding-instructions: true
---

# Agent Hub — Kanban

Every project has a board with the columns **To Do → In Progress → Review →
Done**. Full reference: **[references/kanban.md](references/kanban.md)**.
Scripts live in the shared core tree (`agent-hub/scripts/`) — pass
`PROJECT_ID` and the wrappers handle auth + base URL.

> **Never paste raw `curl` into the chat.** The wrappers under
> `scripts/` are the single source of truth.

## Self-reporting flow

1. **Create** a card linked to your session when you pick up work. Wrappers
   auto-link via `$AGENT_HUB_SESSION_ID` (default `--session-id` + scoped
   session header on create); you can still pass `session_id` explicitly in JSON
   when using `board.sh create`.
2. **Move** to In Progress when you start; **Review** when the PR is open;
   **Done** on merge.
3. **Comment** on the card when opening a PR, hitting a blocker, or
   finishing a subtask.

```bash
# Deterministic flag-based wrappers (preferred for agent use):
scripts/get-board-state.sh                          # full board JSON
scripts/kanban-list.sh --column "In Progress"       # filtered card list
scripts/resolve-column-id.sh "In Progress"          # name → UUID
scripts/kanban-create-card.sh --title "…" --column "To Do" \
  --priority high
  # --template-id <uuid> applies server template defaults
  # --session-id defaults to $AGENT_HUB_SESSION_ID when set
scripts/kanban-move-card.sh <cardId> "Review"
scripts/kanban-card-templates.sh list
scripts/kanban-card-templates.sh get <templateId>

# Subcommand-style wrappers (raw JSON, thinner layer):
scripts/board.sh  get | list | create | move | update | comment
scripts/epics.sh  list | create | link | unlink
```

## Cards, epics, blockers

Cards carry `priority` (`urgent|high|medium|low`), `assignee`, `labels`,
`session_id`, optional `epic_id`, `pr_url`, `review_status`,
`github_issue_url`, `position`, and timestamps. **Card templates** are
server-backed defaults (`GET/POST/PUT/DELETE
/api/projects/<slug>/board/card-templates`); list them with
`scripts/kanban-card-templates.sh list` and apply on create via
`kanban-create-card.sh --template-id <uuid>` (explicit flags override
template fields). **Do not self-stamp
`assignee` on create** — leave it `null` and let the assign endpoint or the
autonomous loop fill it in. The server normalises a stray agent id to the
agent's display name, but pre-stamping reserves the card out of the
autonomous pool, which is almost never what you want.

Epics group cards; autonomous epics (`autonomous: true`) drive dispatch.
Blockers (`kanban_card_blockers`) cycle-check on insert.

Phases run sequentially in saved order: every card in an earlier phase must
reach Done before a later phase starts. Parallel work belongs within a phase.
Cards in one phase run at the same time and their PRs conflict when they
change the same source files, so name each ticket's main files and put
same-file tickets in different phases or chain them with a blocker. Shared
registries every card appends to (`.agent-hub/features.yaml`,
`.agent-hub/ci.yaml`, `docs/api/openapi.yaml`) are not a reason to split.
When scoping, put prerequisites first and record actual ticket dependencies as
blockers. After changing tickets or blockers, call
`POST /api/projects/<projectId>/board/phases/reorder` with
`{"epicId":"<epic-id>","sortByDependencies":true}` to verify and save dependency
order before declaring the epic ready. If the phase graph has a cycle, split
or regroup tickets and retry. Do not start later phases to bypass blockers.

## Done-state contract

A card may move to **Done** only when:

- **(a) Full scope shipped** — every acceptance criterion delivered in
  user-visible form, OR
- **(b) Spec / Partial** — title prefixed `[Spec]` / `[Partial]` AND a
  comment on the card lists the follow-up card IDs.

Otherwise the card stays in **In Progress** or **Review**. The
end-of-session announcement must state the user-visible delta. Full rules:
wiki page _Kanban Done-State Contract — When a Card May Move to Done_.

## Column IDs are per-project

Column UUIDs are per-project; always discover them with
`scripts/board.sh get` (or `scripts/resolve-column-id.sh "<name>"`) before
moving cards. Hard-coding IDs breaks when a project re-creates its board.

## See also

- Core skill `agent-hub` — env contract, auth, error self-reporting,
  cross-cutting wrappers.
- `references/kanban.md` — full endpoint reference (Read with the absolute
  path emitted in the injection).
