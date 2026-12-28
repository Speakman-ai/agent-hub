---
name: agent-hub-sessions
description: >-
  Agent Hub session lifecycle and multi-agent coordination — message history,
  per-user session ownership, ask mode (read-only / plan mode), the ReAct
  loop, and the <agenthub:close-card> block for auto-closing duplicate /
  already-done cards linked to your session. TRIGGER only on Agent Hub
  session signals: the <agenthub:close-card> block; the words "ask mode",
  "plan mode", "read-only session", "session ownership", "forward session";
  the wrapper scripts/sessions.sh; or URLs under
  /api/agents/<id>/sessions or /api/sessions/<id>. DO NOT TRIGGER on
  generic chat session vocabulary (HTTP sessions, login sessions, terminal
  sessions, browser sessions, REPL sessions, support tickets) — only the
  Agent Hub message/session model. DO NOT TRIGGER on the Claude Code CLI's
  internal sub-agent system, which is separate.
category: platform
version: 2.0.0
keep-coding-instructions: true
---

# Agent Hub — Sessions & Ask Mode

Sessions hold message history; `messages` stores the per-turn log. Full
reference: **[references/sessions.md](references/sessions.md)**. Scripts live
in the shared core tree (`agent-hub/scripts/`).

```bash
scripts/sessions.sh list <agentId>           # sessions for an agent
scripts/sessions.sh messages <sessionId>     # full message history
scripts/sessions.sh ask-mode <sessionId> true|false
scripts/sessions.sh send <workerSessionId> "Continue: …"  # epic manager → its worker
scripts/sessions.sh set-mode <sessionId> manual|review|push|merge|consult  # level picker
scripts/sessions.sh cancel <sessionId>       # Stop button: stop the running turn
scripts/finalize.sh qa [dir]                 # this session's Finalize QA results + screenshots
scripts/finalize.sh readiness <sessionId>    # may Finalize start? (exit 3 if not)
scripts/finalize.sh start <sessionId> [--mode full|checks|review]  # refuses unless ready
```

`set-mode`, `cancel`, `readiness` and `start` act on the session you name, and
only on sessions the caller owns (others answer 404). They are for acting on a
person's explicit request. Levels `push` and `merge`, and Finalize on a session
at either level, push or merge without anyone pressing a button: get the
person's approval (`approval` ReAct action) first, with `action` exactly
`set_level_push`, `set_level_merge`, `finalize_push` or `finalize_merge` and
`target` exactly the session id. The server enforces it: without a matching
Allow from the session owner it answers 403 `approval_required`, and an Allow
once covers one call. After Allow for this session, still request approval
before each call; it is approved without asking. A desktop-run session's
Finalize starts only from the desktop app on its machine.

To start another session, emit one fenced `agenthub:forward` card and stop.
That includes "forward this session", "spin up a new session for X", and
scheduled check-ins. The person picks Build, Build and Review, Build and Push,
or Auto Merge on the card and presses Session forward; that button is the only
way an agent starts a session. A workflow project has no build levels, so set
`"mode": "consult"` for it. There is no script or API call for agents to start
a session themselves, with one exception: the user's hub assistant, from a hub
channel session, may start read-only consult sessions and follow up on them
with `scripts/relay.sh start|send` (refused for every other session, and for
build levels). Their results come back to that channel as a `## Relay update`
turn.

## Posting to Agent Hub chat

`scripts/chat.sh` posts as the session owner; the message shows as written by
your agent and stays unread for the owner.

```bash
scripts/chat.sh channels [--all]                   # your channels (+ joinable)
scripts/chat.sh messages '#deploys' --limit 20     # recent messages
scripts/chat.sh post '#deploys' "Build is green" --ref session:<id>="Fix login"
scripts/chat.sh dm alice "Card is ready" --ref card:<cardId>="WEB-12"
```

A channel is an id or a name (`#` optional); posting joins a public channel
first. A body of `-` reads stdin.

## Ask mode (read-only / plan mode)

A session with `ask_mode = 1` runs in **plan mode**: the engine is launched
with `--permission-mode plan`, write tools (Edit / Write / Bash mutating
commands) are blocked, and the agent's job is analysis + planning. Toggle
with `scripts/sessions.sh ask-mode <sessionId> true`. Useful for review,
audit, and exploratory work.

## Agent Hub has no app-level sub-agent dispatch

Agents are peers. There is no block you can emit to spawn a sub-agent or
transfer ownership of a session — that dispatch system was removed. To pull
another agent in, use plain chat, kanban assignment, or Session forward.
The CLI engines run their
own internal sub-agent orchestration, which is separate and unaffected.

## `<agenthub:close-card>` — auto-close a duplicate / already-done card

Marks a kanban card linked to your session as Done with an audit comment.
The server parses it from your final assistant message after the CLI process
closes, so it is terminal in the turn. Rely on **CI and pre-commit hooks**
for verification — the close block is bookkeeping, not validation. The
native Claude Code `Skill` tool is disabled host-side
(`--disallowed-tools Skill`); load skills via `<agenthub:skill>` instead.
See the reference for shape, lifecycle, and the Done-state contract this
composes with.

## Project `mode` and worktree defaults

Projects carry `mode = dev | workflow`. In **workflow** mode, new sessions
default to no per-session worktree, automated GitHub reviewer dispatch is
off, and session-owned PR flows are gated. Check `mode` before assuming
worktree isolation.

## See also

- Core skill `agent-hub` — env contract, auth, error self-reporting.
- `references/sessions.md` — full session schema, block shapes, lifecycle.
