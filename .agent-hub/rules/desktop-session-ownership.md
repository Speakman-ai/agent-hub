---
description: Desktop app session ownership. Every per-session route must be classified hub or local for runner rows.
globs:
  - server/hub-gateway*.ts
  - server/desktop-runner/**
  - server/project-link-transfer.ts
alwaysApply: false
---

# One owner per session id

On the desktop app, a Hub session this computer runs has a local shadow row
under the same id (listed in `project_link_runner_sessions`). The Hub owns that
session. The REST gateway sends every request on it to the Hub, except routes
whose data lives on this machine (worktree, shells, preview, pollers,
artifacts, and similar).

- Every new route under `/api/sessions/:sessionId` or `/api/messages/:messageId`
  goes in `SESSION_ROUTE_OWNERS` in `server/hub-gateway-session-routes.ts` as
  `hub` or `local`. `server/hub-gateway-session-routes.test.ts` walks the app
  and fails on a missing or stale entry.
- Mark a route `local` only when its data really lives on this machine. When
  unsure, use `hub`.
- Do not patch ownership for one route elsewhere in the gateway; change its
  entry in the table.
- Terminal, screencast and chat sockets keep their own ownership handling in
  `server/hub-gateway-ws.ts`; this table covers REST only.
