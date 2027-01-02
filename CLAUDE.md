# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Common Development Commands

### Development Server

- `npm run dev` - Start both client and server in development mode concurrently
- `npm run dev:client` - Start only the React client on port 3050
- `npm run dev:server` - Start only the Node.js server on port 3051
- Per-checkout overrides: the dev server scripts load a gitignored `server/.env.development.local` (real env vars win), and Vite loads `client/.env.development.local`. To run beside the installed desktop app (which owns 3051), put `AGENT_HUB_PORT=3052` in the first and `VITE_API_PORT=3052` in the second.
- Starting a second Hub from inside a session (to test a change): `AGENT_HUB_DATA_DIR="$(mktemp -d)" AGENT_HUB_PORT=3151 AGENT_HUB_DISABLE_DOCKER_FEATURES=1 npm run dev:server` (sessions already have Docker turned off for it; set the last variable to `0` only when the test needs Docker). Never point it at a copy of the live data folder unless the test is about that. It knows it is a second Hub (`server/second-hub.ts`), refuses the live Hub's data folder, keeps clones in its own, and skips the jobs that reach people, AWS, git hosts or the shared Docker daemon; it lists them at startup. Remove Docker resources it created yourself, by name. Never use `docker prune`.
- Every timer, sweep and boot step goes through `runHubJob` / `scheduleHubJob` (and a module's own timer through `hubJobInterval`) with an entry in `HUB_JOBS` (`server/hub-jobs.ts`) that says what a second Hub may do (`server/hub-jobs.test.ts` fails otherwise). A new Hub setting reaches sessions and previews only if `CHILD_MAY_INHERIT` in `server/child-env.ts` lists it.
- `npm run dev:local` - Same as `dev` but runs the server with `AGENT_HUB_MODE=local`, the single-tenant bypass the Electron bundle uses (no login screen, synthetic Owner). Use it to reproduce desktop-install behavior; use plain `dev` when working on login, JWT, orgs, or multi-user paths, since the bypass hides them.

### Build Commands

- `npm run build` - Build the client React application
- `npm run install:all` - Install dependencies for root, server, client, and mobile

### Individual Component Commands

- **Client**: `cd client && npm run dev` (Vite dev server on port 3050)
- **Server**: `cd server && npm start` (Express server on port 3051, uses `tsx`)
- **Mobile**: `npm run mobile` or `cd mobile && expo start` (Expo dev server)

### TypeScript

- `npm run typecheck` (repo root) — runs `tsc --noEmit` across server, shared, client, mobile, electron, and e2e
- Per-package: `cd server && npm run typecheck`, `cd shared && npm run typecheck`, `cd client && npm run typecheck`, `cd mobile && npm run typecheck`, `npm run typecheck:electron`, `npm run typecheck:e2e` (never bare `npx tsc` in a script; `server/typecheck-scripts-hermetic.test.ts` fails it)
- Requires each package's `node_modules` with devDependencies (use `npm run install:all` or `npm ci --include=dev` per package)
- Server uses `tsx` for runtime (no build step); client/mobile use Vite/Metro bundlers

### Lint & Format

- `npm run lint` - Run ESLint across the repo
- `npm run lint:fix` - Run ESLint with `--fix` to auto-correct where possible
- `npm run format` - Format `server/`, `client/src/`, `mobile/src/`, `shared/`, `electron/`, and `e2e/` with Prettier
- `npm run format:check` - Check formatting without writing (used in CI/pre-commit)
- When a user corrects a mistake agents keep repeating, load the `correction-to-check` skill: it turns the correction into a code change, lint rule, type, or test instead of a new line here.

## Architecture Overview

This is a full-stack Agent Hub application that manages and interfaces with AI agents (Claude Code and Cursor Agent).

### Core Components

**Server (`/server`)** — **TypeScript** (strict mode, ESM)

- **Express.js** backend with WebSocket support for real-time chat
- **TypeScript** with `strict: true`, using `tsx` for runtime and `tsc --noEmit` for type checking
- **SQLite database** (`better-sqlite3`) for sessions, messages, boards, wiki
- **Project→Agent hierarchy** - Projects are top-level entities (with `cwd`, `ahw` workspace, color); each project contains one or more agents. Defined in `server/projects.json`.
- **Centralized config** - `~/.agent-hub/data/config.json` holds port, CLI binary paths (`claudeBin`, `cursorBin`), and `defaultCwd`. Falls back to `server/config.json` (legacy) if the data-dir copy doesn't exist. Edit here rather than hardcoding.
- **Agent management** - CRUD operations for AI agent configurations
- **Session management** - Persistent chat sessions with message history
- **Background agents** - Project-scoped scheduled agents (wiki backfill, custom agents)
- **Session pollers** - Recurring checks a user starts from a session (`agenthub:poller`); project crons were removed in favor of them
- **Skills system** - Agent-specific skill discovery from workspace directories
- **Memory system** - Daily notes and context files (AGENTS.md, SOUL.md, etc.)
- **Slack integration** - Multi-agent Slack bot support

**Client (`/client`)**

- **React + Vite** frontend with Tailwind CSS (**TypeScript**, strict mode)
- **WebSocket connection** for real-time chat streaming
- **Agent selection** and configuration interface
- **Session management** with persistent chat history
- **Skills browser** - View and manage agent-specific skills
- **Settings pages** - Configure agents, projects, integrations
- **Memory interface** - View and edit agent memory files

**Mobile (`/mobile`)**

- **React Native + Expo** mobile app (iOS & Android) (**TypeScript**, strict mode)
- **1:1 feature parity** with the web client
- **Drawer navigation** for agent/session sidebar (swipe to open)
- **Real-time chat** via WebSocket with streaming responses
- **Skills & Context** - Browse skills and edit context files
- **Settings** - Slack bots, agent configuration
- **Auto-connects** to local server using Expo's dev host detection
- **Dark theme** matching the web app's color palette

### Key Architecture Patterns

1. **Multi-Engine Support**: Supports both Claude Code and Cursor Agent with different CLI invocation patterns
2. **Agent-Workspace Binding**: Each agent has a configurable workspace directory with context files and skills
3. **Enriched System Prompts**: Automatically builds prompts from agent config + workspace context files + skills + memory
4. **Real-time Streaming**: WebSocket-based chat with live response streaming
5. **SQLite-Backed Persistence**: All sessions, messages, and agent data stored in local SQLite database
6. **Flat Agent Model**: Agents are dedicated ("full-stack" or specialist) and are brought in through plain chat, kanban assignment and Session forward. Multi-agent sessions are internal: only the Finalize reviewer joins a session that way, with no user-facing UI. There is **no** `<delegate>` / `<handoff>` sub-agent dispatch system. The CLI engines (Claude Code, Cursor) handle their own internal sub-agent orchestration.

### Database Schema

- **sessions**: Chat sessions linked to agents with engine/model info
- **messages**: Individual chat messages with role (user/assistant)
- **restart_resumes**: The turns a Hub restart interrupted, with the Finalize run each was working for, until the turn ended or was given up (`server/restart-resumes.ts`). While a session has a row, boot leaves that run alone
- **model_spend_turns**: What each CLI run cost, by project, epic, session and agent (`server/spend-ledger.ts`, read through `server/project-spend.ts`). Has no foreign keys, so spend stays counted after a session is deleted. New code that runs an engine for a session records it with `createSpendRecorder`
- **goal_measure_values** / **goal_measure_gaps** / **project_goal_edits**: The measures of a self-running project's goals by UTC day (or why one could not be read that day, which `goalMeasureAt` gives instead of an older value), and the goals files people saved in project settings (`server/project-goals-store.ts`). The goals themselves are `.agent-hub/goals.md` in the repo, read through `server/project-goals.ts`. A new measure source registers itself in `server/goal-measure-registry.ts`
- **launch_runs** / **launch_run_steps**: The launch of a project created with the self-running option, from its description to the live app (`server/launch-run.ts`): one per project ever, recorded only while the project is created. A module adds a requirement or rule to the plan with `registerLaunchPlanItem` (`server/launch-plan-items.ts`)
- **product_owner_runs** / **product_owner_epics** / **product_owner_projects**: What the product owner of a self-running project planned next and why, and whether the epic's measure moved (`server/product-owner.ts`). A module adds what the planner reads with `registerProductInput` (`server/product-owner-input-registry.ts`)
- **outreach_runs** / **outreach_drafts** / **outreach_contacts** and companions: What the outreach agent of a self-running project drafted, what was sent, and whom the project may never write to again (`server/outreach.ts`, `server/outreach-send.ts`). The agent only hands in drafts (`server/outreach-drafting.ts`); everything that leaves goes through `server/outreach-platform.ts`, which tests and previews replace with `setOutreachPlatform`. `docs/deployment/outreach.md` has the rules
- **operations_reports** / **operations_report_settings**: The reports a self-running project sent its owner, as they were sent, and their schedule (`server/operations-report.ts`). A module adds a section with `registerReportSection` (`server/operations-report-registry.ts`)
- **visit_counts** / **visit_landings** / **visit_batches** / **visit_apps** in `orgs.db`: visits and sign-ups of production apps by source and UTC day, as the edge's visit counter (`server/visit-counter/`) reported them (`server/project-acquisition-store.ts`, read through `server/project-acquisition.ts`). Counts only: nothing that stands for a visitor or a visit may be added. `docs/deployment/visitor-sources.md` has the rules
- **stripe_connections** / **stripe_connection_requests** / **stripe_connection_notices** in `orgs.db`: the Stripe account of a self-running project, live and sandbox, with its two restricted keys encrypted (`server/billing/stripe-connection.ts`). Get a client with `stripeFor` and the app key's way into an environment from `server/billing/stripe-app-env.ts`; nothing else may read a key or call Stripe. What an app prints when Stripe refuses it a session is a claim, read only by `server/billing/stripe-refusals.ts`. `docs/deployment/stripe-connection.md` has the rules
- **stripe_account_history** in `orgs.db`: which Stripe account such a project had when, per mode, written with every connect, replace and disconnect (`server/billing/stripe-account-history.ts`). Whether two figures are of one business is asked of `accountStretch` and never inferred from what was read. A goal measure whose source can change what it is of gives a `basis`, and values with another one are not compared
- **billing_plans** / **billing_plan_changes** / **billing_plan_prices** and companions in `orgs.db`: what the app of a self-running project sells, and every change with who made it and why (`server/billing/plan-catalog-store.ts`). A plan is stored only once Stripe confirmed it. All changes go through `changePlans` (`server/billing/price-change.ts`), which holds the limits; get the plan of a Stripe price from `planOfPrice`. `docs/deployment/plans-and-prices.md` has the rules
- **revenue_sync** / **revenue_ledger** / **revenue_subscriptions** and companions in `orgs.db`: what the live Stripe account of a self-running project earned, by Stripe's ids (`server/billing/revenue-sync.ts`). Read figures through `projectRevenue` (`server/billing/revenue-figures.ts`) and single refunds, disputes and failed renewals through `billingRecords` (`server/billing/revenue-store.ts`). Nothing that names a buyer may be added, and a period that was not read is null with a reason, never zero. `docs/deployment/revenue.md` defines every figure
- **billing_site_checks**: What the last check of a self-running project's pricing page (`live`) and of its checkout, webhook and paywall in a test environment (`sandbox`) saw, and the one card of each (`server/billing/billing-site-watch.ts`). The items are `server/billing/billing-baseline.ts`; ask `billingStanding` how one stands. Nothing may start a checkout with live keys. The line an app prints when Stripe refuses a session is `server/billing/stripe-refusal-line.ts`
- **billing_disputes_noted** / **billing_rate_signals** / **billing_rate_levels**: what the Hub did about the refunds, disputes and failed renewals of such a project (`server/billing/billing-events-review.ts`): who was told of which dispute, and which rate is above its level. The events themselves are read with `billingEvents` (`server/billing/billing-events.ts`) from the revenue records. Nothing may refund, answer a dispute or write to a buyer. `docs/deployment/billing-events.md` has the rules
- **security_finding_work** / **security_check_state**: What the Hub keeps about each security finding of a self-running project beside the scanner tables (since when, its card, how far its automatic fix is) and when it was scanned last (`server/security-findings.ts`, `server/security-fixes.ts`, `server/security-checks.ts`). How a finding stands is never read from `security_scan_findings.status` there, but from `trackedFindings`, whose rule is the table in `server/security-finding-state.ts`
- **evidence_events** / **evidence_settings**: What the evidence log of such a project would otherwise lose, added and never changed (`server/security-evidence-store.ts`). `server/security-evidence-log.ts` says which entries are read from other tables instead; nothing may delete those rows earlier than the log's retention
- **outreach_site_checks**: What the last check of a self-running project's live site saw of the landing page, search basics and sharing links, and the one card it filed (`server/outreach-site-watch.ts`). The items are `server/outreach-baseline.ts`; ask `outreachStanding` how one stands
- **automatic_work_stops**: Each time such a project stopped its own automatic work, why and for how long (`server/project-stop-history.ts`)
- **heartbeat_logs**: Historical per-agent check-in rows (no longer written)
- **crons** / **cron_logs** (unused): left from the removed project crons feature; nothing reads or writes them
- **escalations**, **ios_builds**, **ios_build_artifacts**, **code_chunks**, **replay_playlist\***, **skill_eval_runs**, **lesson_eval_requests**, **workflows** / **workflow\_\***, **google_chat_event_subscriptions** and its companion push tables (unused): left from removed features; nothing reads or writes them, except that an instance backup still exports the workflow tables
- **qa_plans** / **qa_cases** / **qa_runs** / **qa_results**: what Finalize QA and the readiness check tested, and with kind `card` the acceptance cases of a card or session agreed before the build (`server/card-acceptance-cases.ts`). `server/qa-old-data-removal.ts` deletes what QA against deployed servers left there when a database is first opened, after writing the plans to `old-qa-data-<date>.json` in its data folder; `qa_old_data_removal` records that it is done. `qa_plans.target_url`, `qa_plans.epic_id` and `qa_results.finding_card_id` are unused and stay for rollbacks
- **signal_cards**: Which card stands for which production signal (`server/signals/`): one current row per project, source and source id, plus the rows of earlier cards. Sources call `fileSignalCard` / `resolveSignal` and never create cards or sessions themselves
- **escaped_defects**: Which merged card probably caused a production defect, a rollback or a revert (`server/signals/escaped-defects.ts`). Places that see a defect call `reportDefect` (`escaped-defect-events.ts`); read links with `listEscapedDefects` and hear of new ones with `onEscapedDefect`
- **correction_checks**: Checks that came from a mistake: ones a person started, and with `source_type` `proposal` ones the Hub proposed (`server/check-proposals.ts`, made by `server/learning-triggers.ts` from **chat_rules** and the Finalize history, attempts in **check_proposal_runs**). Read checks through `server/correction-checks.ts`, which leaves out proposals nobody approved
- **support_ticket_card_links**: Every card a support ticket was ever linked to; `support_tickets.converted_card_id` is only the current one. Release lookups go through `ticketsOfCard` / `supportTicketIdsForCards` (`server/support-tickets-store.ts`), which read it; for a recorded `deployment_release_items` row use `ticketsOfReleaseItem`, never its `support_ticket_id` alone
- **desktop_containers** / **desktop_home_objects** in `orgs.db`: left from the removed computer tool; only `server/desktop/stored-desktop-cleanup.ts` reads them, to delete the stored desktops they point at
- **organization_workflow_sessions** / **organization_dispatch_requests** (unused), plus `business_organization*` in `orgs.db`: left from the removed business Organizations feature; nothing creates, reads or writes them
- **slack_messages**: Slack bot interaction history
- **delegations** / **handoffs** (legacy): historical read surfaces are transitional and scheduled for removal with the history cleanup migration. The dispatch modules are gone, and new rows are no longer written.

### File Structure Conventions

- **Agent workspaces** contain:
  - Context files: `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `TOOLS.md`, `MEMORY.md`
  - Skills directory: `skills/` with `SKILL.md` frontmatter files
  - Memory directory: `memory/` with daily note files

### Integration Points

- **Claude Code CLI** and **Cursor Agent CLI** paths are configured in `~/.agent-hub/data/config.json` (`claudeBin` / `cursorBin`). Falls back to `server/config.json` if the data-dir copy doesn't exist. The built-in defaults point at `/usr/local/bin/claude`; update in config.json for your environment.
- **Slack Bot Framework**: `@slack/bolt` for multi-agent Slack integration
- **Scheduling**: `node-cron` drives background agents, autonomous dispatch, reapers, and other system ticks

## Working Inside the Agent Hub App (Runtime Integration)

When a Claude Code (or Cursor / Codex / Gemini) session runs **inside** Agent
Hub, the app drives it through a small protocol layered on top of the normal
CLI. None of this applies to a plain `claude` invocation in a terminal — it
only matters for sessions the Hub spawns. Most of it is also injected into the
runtime system prompt; this section documents it so the contract lives in the
repo too.

### Env contract (server-injected)

The server injects these into every spawned session; scripts and API calls
read them. Never hardcode ports or keys.

| Variable               | Purpose                                                                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `AGENT_HUB_URL`        | REST/WS base (defaults to loopback `http://127.0.0.1:<port>`; remote workers use `AGENT_HUB_AGENT_URL` / `AGENT_HUB_PUBLIC_URL`) |
| `AGENT_HUB_API_KEY`    | Sent as `x-api-key`; break-glass key treated as Owner for every org                                                              |
| `AGENT_HUB_SESSION_ID` | This session's id — pass when creating cards to auto-link them to the session                                                    |
| `PROJECT_ID`           | Project slug, e.g. `agent-hub`                                                                                                   |

### Control blocks — naked tags vs fenced

The app parses two **different** shapes out of your message text. Getting the
wrapping wrong means the block renders as inert text instead of being executed:

- **Naked XML tags** (must NOT be inside a code fence):
  - `<agenthub:skill>{"name":"agent-hub-kanban","reason":"…"}</agenthub:skill>` — load a registered skill into the next turn.
  - `<agenthub:react>{"actions":[…]}</agenthub:react>` — run a host-mediated ReAct action mid-turn (see tools below).
  - `<agenthub:close-card>{"reason":"duplicate|already-done","note":"…"}</agenthub:close-card>` — auto-move the session's linked card to Done with an explanatory comment.
- **Fenced code block** tagged ` ```agenthub:ask `: render a rich multi-choice picker (1–4 questions, 2–4 options each). The user's reply comes back as a matching `agenthub:ask:answer` fenced block. Do **not** use an XML tag for this one.

### ReAct tools (`<agenthub:react>` actions)

The host executes each action, appends a compact observation, and may
auto-continue the same turn:

- `wiki` (`query`) — hybrid retrieval over the per-project wiki (FTS5).
- `skill` (`name`) — load a registered skill.
- `web` (`query`) — live web search (requires `SERPER_API_KEY` / `WEB_SEARCH_API_KEY` on the server).
- `features` (`op`: `lookup` with `query`, or `list`) — the project's feature map, `.agent-hub/features.yaml`: per feature, the route, user steps, proof it works, and owned path globs. Look up the feature you change instead of guessing how a user reaches it; update the file when you add or change one. Parsed by `server/feature-map.ts`, edited in project settings (REST: `/api/projects/:projectId/features`).
- `browser` (`op` + operands) — host Chromium via Stagehand (`navigate`, `click`, `type`, `extract`, `screenshot`, `read_page`, …). Egress policy blocks private/loopback/metadata targets on explicit `navigate` and `back`/`forward`, but not on every act-driven transition — plan isolation accordingly.
  The `browser` Chromium is the **public-web surface**: every observation ends with a `Surface: web … · URL: …` trailer, and humans watch it live (and can click/type/navigate in it) through the **Agent browser** pane, fed by the dedicated `/api/sessions/:id/browser/ws` screencast channel (`server/browser-screencast.ts`, `server/browser-screencast-websocket.ts`). Human input is refused while an agent step is in flight and runs the same URL policy as the agent's `navigate`. Local-target refusals point at the `preview` tool.
- `preview` (`op` + operands) — observe, start, and drive **this session's dev preview** (`start`, `state`, `logs`, `screenshot`, `navigate` by route, …). Agents can boot via `op: "start"` (same path as the toolbar); stop stays human-only.
  Both Hub surfaces also take the read-only inspection ops of the `devtools` tool under their own tool name: `console`, `errors`, `network`, `network_detail`, `dom`, `accessibility`, `storage`, with the same arguments and masking (`shared/utils/devtoolsTool.ts`). The recorder and read ops are the desktop debug browser's own (`shared/utils/devtoolsRecorder.ts`, `shared/utils/devtoolsInspector.ts`) fed by a Playwright CDP session (`server/browser-devtools.ts`): every agent and preview browser records from launch, per page bounded by `CLOUD_CAPTURE_LIMITS`, at most `CLOUD_MAX_RECORDERS` pages Hub-wide (least recently used stops first), freed on close. Each surface first decides which documents it may read at all (`documentPolicyFor`): the preview only its configured origin (`resolvePreviewDriveOrigin`, the same pin the drive ops use), the web browser only what its own `navigate` could reach, so never the Hub's loopback or private network (judged for request URLs too there). Records are also judged by the page they were recorded on, so a browser log captured off the allowed page stays withheld. On the web surface storage and body reads then go through the site policy's `ask` approval. A recorder whose CDP session closed is replaced on the next read. Interception, debugger, performance and memory ops answer desktop-only.
  The `preview` drive Chromium is a separate, origin-pinned **preview surface** (`preview:<sessionId>` in the browser registry): observations end with `Surface: preview (… pinned to <origin>) · URL: …`, and an origin escape points back at the `browser` tool for public URLs. Humans watch it live in the **Agent browser** pane (same screencast as public-web; the badge reads `preview`). The iframe preview pane is still the human's own view of the running app, and it reports the page the human is on (`PUT /api/sessions/:id/preview/viewing`, fed by a location script the preview proxy injects; `server/preview/preview-viewing.ts`): each turn starts with a note naming that route, and `screenshot`/`read_page`/`extract` first move the drive browser to it when the human has moved since the last follow.
- `editor` (`op: "open"`, `path`, optional `line` / `column`): show a session file in the Code view's embedded editor (desktop app, only while that view is open) without taking keyboard focus. `server/devtools/editor-react.ts`, sent to Electron main as `open_file` on the devtools channel.
- `devtools` (`op` + operands): read and drive the **debug browser of this session's Code mode window** (desktop app only; documented in the prompt only while that window is open). Reads: `tabs`, `console`, `errors`, `network`, `network_detail`, `dom`, `accessibility`, `storage`, `screenshot`, each with an optional `tab`. Control, evaluate and interception ops (defined with their policy kind table `DEVTOOLS_CONTROL_OP_KINDS` in `shared/utils/devtoolsControl.ts`): navigate, back/forward/reload, click, type, select, scroll, wait, press, hover, upload (worktree files only, same realpath rule as the editor bridge), dialog, new/switch/close tab, evaluate, cookie and storage writes, intercept (block, delay, modify, stub by URL pattern, method and type; reaches the page's out-of-process iframes and workers through the recorder's child sessions), bypass_service_worker, frames (evaluate's `frame` takes a frame id, `url:` match or iframe selector, any origin, judged by the frame's own site), throttle, emulate, clear_cache, status, reset. The server step is `server/devtools/devtools-control-react.ts` (navigate is judged by its destination, input follows block and ask rules, evaluate, storage writes and interception ask unless the site is allowed, and the page an op lands on is checked again); Electron runs them in `electron/debug-browser-control.ts` (isolated-world target resolution, CDP input, dialogs never hang an op, turn-taking with the person) and `electron/debug-browser-intercept.ts` (Fetch, every paused request answered or timed out, torn down on tab close, detach, window close or Reset). Interception, emulation and throttling are per tab, shown as a badge with Reset in the Browser view, and the agent is told of a Reset in its next result. Recorded flows (`flow_list`, `flow_show`, `flow_edit`, `flow_run`, `flow_export`; schema, selector choice, step building and Playwright export in `shared/utils/devtoolsFlows.ts`): the person's Record button in the Browser view captures their run-through through an isolated-world script with a Runtime binding (`electron/debug-browser-flows.ts`) into `.agent-hub/flows/<name>.json` in the session folder; values of password and other secret-looking fields are never stored, only a named placeholder. `server/devtools/devtools-flows.ts` runs a flow as one `runDevtoolsControlStep` per step, so policy and approvals apply per step; placeholder values come from a credential request or the owner's stored skill credentials (`sources` per placeholder, names only; read by the local server for its own sessions, or for a desktop-run session from its Hub over the runner socket with `flow-secret` frames that `server/desktop-runner/hub-flow-secrets.ts` answers only for the session owner's machine), or from a masked prompt in the Browser view, are held by Electron main for the run (a stored value only with the sites the app sealed when the person recorded the field or answered the prompt, `electron/flow-site-seal.ts`, sealed per use so a fill's seal does not pass for a prompt, and typed only on a page at one of them, or for a prompt answer only once the prompt opens and the document that opened it is at one, after the person allows it off loopback), and are typed where the server sends a run token into a field first marked secret (drawn masked, read back by control ops only as a length), so they never appear in a flow file, the run's output, the audit log or a screenshot; the page holds a typed value like any other, so page-reading ops such as `evaluate` could read it, and the prompt tells the agent not to. Export writes inside the session folder and never overwrites unless asked. JavaScript debugger ops (`set_breakpoint` by worktree file and line or by URL, logpoints, `pause_on_exceptions`, `pause`, `wait_for_pause`, `call_stack`, `scope`, `evaluate_on_frame`, `step_over`/`step_into`/`step_out`, `resume`, `breakpoints`, `remove_breakpoint`, `debugger`) are defined in `shared/utils/devtoolsDebugger.ts`, judged by `server/devtools/devtools-debugger-react.ts` (pausing and conditions or log messages are `pause`/`evaluate` kinds, scope reads `read_sensitive`, resume and listing are never refused) and run by `electron/debug-browser-debugger.ts`, which enables the Debugger domain lazily per tab, and only for ops the site policy judged as pausing or evaluating (a read such as `wait_for_pause` never turns it on, since once on any pause on the bound site is the agent's) and enforces the never-frozen rule: a pause auto-resumes after its timeout (60 s default, restarted by each debugger op, hard maximum 10 minutes), when the agent's interaction ends (`server/devtools/agent-activity.ts`: no CLI of the session runs, no exit handler with its ReAct actions runs, and no continuation is pending for a short grace, then `DESKTOP_RUNNER_IPC_AGENT_IDLE` to main, and `DESKTOP_RUNNER_IPC_AGENT_ACTIVE` when the next interaction starts; a single CLI exit is not the end), on the person's Resume or Reset, and on tab or window close or a dropped connection; breakpoints not set with `keep` are removed then. Chromium's state is taken from evidence, not from command timeouts: the Debugger domain is `on` (answered, or any Debugger event), `off` (confirmed disable or a new client) or `unknown` (an enable in flight or timed out, reconciled like `on`), and a state-changing command that answers after its timeout is still handled (a late breakpoint id is removed, late exception pausing is set back). Every undo the debugger needs from Chromium (resume, breakpoint removal, exception pausing off, turning the domain off) goes through one per-tab ledger (`owe()` is the only way to add to it, and always reconciles) until Chromium confirms, and op results report what is still unconfirmed instead of claiming success; repeated failures turn the debugger off (which drops everything and lets the page run, and the agent is told), and if that fails too the ledger stays and is retried. Each pause is classified before anything of it is kept (`classifyPause`): only the agent's own pause during its interaction with every frame on the bound site is stored readable; the script pause, another site's frame, a stray pause and any pause between interactions are released unread. Every Debugger.paused event gets a per-tab id and a release names the pause it is for, so a release that outlives its pause (a slow script-pause placement after Reset) never resumes a newer one. A pause stays on record with its Resume button until the release is confirmed, including pauses the agent may not read (the script pause, another site's frame), which show as stuck without frame details; a pause its state cannot explain is released and the setting re-sent. Debugger state is bound to the site it was set up on and to a per-tab generation: breakpoints are placed by script id only in scripts whose frame origin (from Chromium's frame tree and context events, never a page-evaluated value) is that site, new scripts get theirs at a `beforeScriptExecution` instrumentation pause before they run, a main-document change drops every placement and a change to another origin removes breakpoints and exception pausing, Reset, turn end, leaving the site and a lost connection start a new generation at once (so queued or in-flight ops and late placements set nothing; an op keeps the generation it was queued in) and queue their cleanup in the tab's op queue, so cleanup and ops never interleave and a cleanup never clears what a later generation set up, a pause whose stack is not all on that site is resumed unread, and an op whose page navigated while it ran returns `tab_changed` with the origin read afterwards. Source mapping is standalone: `shared/utils/sourceMap.ts` (v3 parsing, sections, ignoreList, worktree path candidates for webpack://, Vite /src and /@fs/, file://) and `electron/debug-browser-sources.ts` (per-tab script registry, maps loaded through the page's network and cached by hash, realpath containment via `code-mode-worktree-path.ts`). Console, exception and request-initiator stack frames are mapped at read time through the same resolver by `electron/debug-browser-frames.ts` (scripts looked up by URL, loaded only from loopback or the tab's own origin) and `shared/utils/devtoolsFrames.ts` (time budget, formatting), used by both the agent's reads (in the devtools router) and the Browser view's Problems drawer (`electron/debug-browser-problems.ts`, human view, opens worktree frames in the editor through the bridge). It also measures: `trace` (around a reload, a `url` load, or a `start`/`stop` window), `heap` (snapshot summary, or with `compare:"previous"` a diff against the tab's previous snapshot this turn) and `coverage` (JS and CSS per file); summaries are built by the Electron-free code in `shared/utils/devtoolsPerf.ts`, runs are managed by `electron/debug-browser-perf.ts` (one trace at a time in the app; stopped on detach, close, timeout or turn end via the `end_turn` request), and raw traces and snapshots are uploaded as session artifacts by `server/devtools/devtools-captures.ts` (kept on disk above 100 MB). Op names and argument parsing live in `shared/utils/devtoolsTool.ts`; the local server (`server/devtools/devtools-react.ts`) applies the site policy and formats observations, and sends each op to Electron main over the fork IPC channel (`DESKTOP_RUNNER_IPC_DEVTOOLS_OP`), where `electron/debug-browser-inspect.ts` answers from the recorder and protocol reads on its client. Every record by who produced it (the recorder stores each console message's and exception's context origin and each request's document URL at capture; unknown provenance is refused while a policy applies) and every URL it holds (found by walking the whole record), every tab by its document's security origin from Chromium (not its URL), and every frame a screenshot or accessibility read can include (the main tree plus each out-of-process iframe target's own tree; unknown when any part cannot be read) goes through one site check (`siteRefusal`); a page or record with no nameable site (about:blank, data:) is refused while a policy applies. loopback is open; elsewhere a blocked site is refused, storage and body reads go through the `ask` approval (a body is judged by its request's site). Policy and approvals sit behind `DevtoolsSitePolicy` (`server/devtools/devtools-site-policy.ts`): a local session uses the local profile, a desktop-run cloud session asks its Hub per op over the runner socket (`site-policy` / `site-approval` frames, answered by `server/desktop-runner/hub-site-policy.ts`, which raises the approval in the Hub's approvals table), and an unreachable or too-old Hub refuses everything off loopback. Reads are pinned to the checked tab and the approved request URL, and a page read is watched for its whole duration over the recorder's client (main-document changes for every read, any frame change for a screenshot), so a change between the two end checks still discards the result.

### Talking to the Hub API — use the bundled wrappers, not raw curl

The kanban / wiki / sessions / board helper scripts (`server.sh`, `board.sh`,
`kanban-create-card.sh`, `kanban-move-card.sh`, `wiki-search.sh`,
`log-tool-error.sh`, `artifacts.sh`, …) ship with the **bundled `agent-hub`
skill**, not in this repo's `scripts/`. The Hub injects them into the session
workspace. They handle base URL + auth for you. **Do not hand-roll `curl`
against the board/wiki API** — JWT-enabled deployments return `401` without the
`x-api-key` header. If you need a script that isn't loaded, load the skill via
`<agenthub:skill>{"name":"agent-hub"}</agenthub:skill>`. The full request/
response shapes are published at the OpenAPI page generated from the Zod
registry.

### Session worktree vs project checkout

Each session with a worktree is a dedicated checkout under
`~/.agent-hub/workspaces/<project>/session-<id>`, on the branch
`agent-hub/<agentId>/session-<id>`. **All commits that should ship must happen
in this session worktree.** The shared project checkout under
`~/projects/<project>` (or `/app`) is a _different_ working copy — commits
there do not enable Finalize on the session. Never `cd` out of the worktree to
commit. See "Git Workflow — One Session, One Worktree" below.

### Self-reporting

Create a kanban card when picking up significant work (pass
`session_id: $AGENT_HUB_SESSION_ID`), move it as state changes, and search /
update the project wiki rather than duplicating pages. When a tool failure
blocks you, append a one-line record with `log-tool-error.sh`.

## Project Rules

Prose rules for agents go in `.agent-hub/rules/<name>.md`, one rule per file, with Cursor-style frontmatter: `description`, `globs` (Claude's `paths` also works) and `alwaysApply`. Prefer a check over a rule (`correction-to-check` skill); don't append rules to this file. The Hub also reads `.cursor/rules/**/*.mdc`, `.claude/rules/**/*.md`, root `CLAUDE.md` and root `AGENTS.md` without writing them. Parsing is `shared/utils/projectRules.ts` and `server/project-rules.ts`; selection is `server/rules-resolver.ts`.

- **Modes**: `alwaysApply: true` is inlined every turn. With `globs`, inlined when the session diff, the user message or the linked card names a matching path, otherwise listed in the Rules index. Description only: listed in the index, loaded with `{"tool":"rule","name":"..."}`. Neither: loaded only by `@rule-name` in the composer. Bad frontmatter loads as manual with a parse error.
- **Personal rules**: per user in the Hub DB (`/api/me/rules`, Project settings > Rules), for one project or all of the user's projects, applied only to sessions that user owns, never committed.
- **API**: `POST /api/projects/:projectId/rules?sessionId=` writes `.agent-hub/rules/<name>.md` in that session's worktree (`PUT`/`DELETE .../rules/:name` change it); it never touches the shared checkout. An agent with the global key reaches `/api/me/rules` as its session's owner.
- **Engine dedup**: the Hub skips what the engine loads itself (claude-code: `CLAUDE.md`, `.claude/rules`; cursor-agent: `.cursor/rules`, `AGENTS.md`; codex-cli: `AGENTS.md`). Always-on rules over 12 KB raise a warning.

## Git Workflow — One Session, One Worktree

Commit in the session worktree, then stop: rebase on `origin/main`, commit, and let **Finalize Code Changes** push, open the PR and merge. The session follows whatever branch its worktree has checked out (`server/session-branch-follow.ts` records HEAD at each turn end), so `git switch <pr-branch>` to change an existing PR and `git switch -c <name>` for new work both ship through Finalize, which updates an open PR for that branch in place. It never follows the base branch, and Finalize refuses to push it. The session git guard (`server/finalize/spawn-guards/git`) refuses `git worktree add`, `git push`, and `git commit --no-verify`, each with an error that says what to do. In a Manual session a human can push the checked-out branch from the session's Push button without running Finalize. Never merge your own PR.

### This repo's git is hosted on Agent Hub, not GitHub

`origin` points at this deployment's Agent Hub git host, on a `/git/agent-hub.git`
path (run `git remote -v` to see the concrete URL). The `github` remote is a
**mirror** — pushing there or opening a PR there does not reach the review flow
anyone uses. So `gh pr create` is the wrong tool here; it targets the GitHub
mirror.

Push to `origin`, then open the PR through the Hub's native API (project id
`agent-hub`) using the bundled `ah-api.sh` wrapper:

```bash
ah-api.sh POST /api/projects/agent-hub/pulls \
  -d '{"headBranch":"<branch>","baseBranch":"main","title":"…","body":"…"}'
```

Use the wrapper, not raw `curl`. Native PR rows must name a real Hub user, and
the global `AGENT_HUB_API_KEY` carries no identity — a request holding only that
key gets `401 Authentication required to create a pull request` on auth-enabled
deployments. `ah-api.sh` also sends `X-Agent-Hub-Session-Id`, which attributes
the PR to the session owner (`sessionId` in the body works too).

Push the branch first — the endpoint 404s on a branch missing from the hosted
repo. Keep using `gh` for GitHub **Actions** runs and logs, since deploys and the
ECR publish still run there. Full detail, including the review/comment endpoints,
lives in `.cursor/rules/git-hosted-on-agent-hub.mdc`.

## Kanban Card Hygiene — Done-State Contract

Full contract in the wiki: **`kanban-done-state-contract-when-a-card-may-move-to-done`**. Read it once; the rules below are the operational summary.

A card may move to **Done** only if **one** of these holds:

- **(a) Full scope shipped** — every acceptance criterion in the card description was actually delivered in user-visible form.
- **(b) Partial / spec only** — the card title is prefixed `[Spec]` or `[Partial]`, AND a comment on the card lists the follow-up card IDs that cover the gap. Both halves are required: the prefix makes the gap visible at-a-glance; the IDs make the remaining work findable.

There is no third option. If neither holds, the card stays in **In Progress** or **Review** until follow-up cards exist.

### At PR-merge time (lead checklist)

Before moving a card to Done after a PR merges:

1. Diff the PR contents against the card's acceptance criteria.
2. If scope shrank: **create the follow-up cards first**, wire blocker edges, link them under an epic if there's one, retitle the original card with `[Spec]` / `[Partial]`, and post a comment on the original card listing the follow-up IDs and a one-line "why we split" rationale.
3. **Then** move it to Done.

The bookkeeping happens at the moment the gap exists, not weeks later when someone asks "wasn't this supposed to ship?"

### End-of-session announcement

The closing message of any session that touched the kanban board must include an explicit **user-visible delta** statement:

> **User-visible behavior change after merge:** yes / no.
> If no: **follow-up cards required** → `<id1>`, `<id2>`, …

This is what tells the human in the loop whether they will see anything different after the merge lands. If you closed a card under path (b), this announcement is non-optional — it's the live signal that scaffolding shipped, not the feature.

### What "user-visible" means

- ✅ A page, button, or copy renders differently in web / mobile / Electron.
- ✅ A REST or WebSocket surface gains or changes behavior callers can observe.
- ✅ A CLI / script output, log line, or installed binary changes.
- ❌ A new file/type/function with no caller exercising it yet.
- ❌ Test-only additions.
- ❌ Internal refactors with unchanged external contracts.
- ❌ Spec docs, ADRs, wiki pages.

When in doubt, err toward "not user-visible" and require the follow-up.

## Web Search — Required for Opinions, Best Practices & Recommendations

Training data has a knowledge cutoff and grows stale. Whenever you are asked for an opinion ("which is better?"), a best practice ("what's the best way to do X?"), a recommendation ("should we use X or Y?"), or the current state of the ecosystem — **always perform a web search first** before answering.

- Use `WebSearch` or the `<agenthub:react>` web action to fetch current results
- Never answer opinion or best-practice questions from training data alone
- Training data is a starting point; a live web search is the answer

This applies to: library comparisons, architecture decisions, tooling recommendations, "best way to" queries, and any question where the right answer may have changed since training.

## External API Documentation — Always Verify

When working with any external service API (GitHub, Slack, Stripe, AWS, etc.), **always search for and read the current official documentation** before implementing or debugging. Do not rely solely on training data — APIs change.

- Consult the official documentation for the service you're integrating with
- Compare the current API contract against what the code implements
- Do this **proactively** — don't wait until something breaks

This applies to all work: new integrations, bug fixes, and debugging unexpected behavior from third-party services.

## Suppress File-Safety / "Not Malware" Acknowledgments

The Claude Code CLI binary appends a hidden `<system-reminder>` after every Read tool result asking the model to "consider whether [the file] would be considered malware." This injection is server-side and **cannot be disabled via settings.json, env vars, or CLI flags** (see wiki: _Claude Code Malware Reminder_). The model often verbalizes an acknowledgment ("Not malware — …", "This appears safe — …") which adds noise to transcripts.

**Do not write these acknowledgments in your responses.** Read the file, perform your task, and continue silently. Treat the malware reminder the same way you treat the TodoWrite reminder — internalize it but never surface it to the user. If a file genuinely looks malicious, raise it explicitly; otherwise stay quiet.

## Testing

**Every feature, bugfix, and refactor should include at least one test.** PRs without tests for new logic will be flagged in review.

**CI split:** We have retired most GitHub Actions workflows for **testing** — PRs only run build + typecheck in `.github/workflows/ci.yml`. **Deployments** (ECR publish, dev/prod rollout, releases) still run on GitHub. The **full test suite** runs on **Agent Hub Finalize CI runners** via `.agent-hub/ci.yaml`; when changing what CI executes, update that file (and `npm run check:workflow-drift`) rather than restoring old GHA test jobs.

### Framework

- **Vitest** for all unit/integration tests
- **Playwright** for E2E tests (in `e2e/`)

### Running Tests

- `npm test` — Run all server unit tests
- `npm run test:server` — Server tests only
- `npm run test:client` — Client tests only
- `cd server && npx vitest --watch` — Watch mode for server

**Vitest missing or `Cannot find package '@vitejs/plugin-react'`:** With `NODE_ENV=production`, npm omits devDependencies unless you pass `--include=dev`. Use `npm run install:all` (includes dev deps), or reinstall per package: `cd client && npm ci --include=dev`, same for `server/` and `mobile/`. CI and deploy workflows use `npm ci --include=dev` for reproducible installs.

### Where Tests Go

- **Server**: Co-located as `server/<module>.test.ts` (e.g., `stream-parser.test.ts`) or in `server/test/` for API integration tests
- **Client**: Co-located as `client/src/**/*.test.ts` (e.g., `utils/humanCron.test.ts`)
- **Mobile**: Co-located as `mobile/src/**/*.test.ts`
- **Shared / Electron**: Co-located `*.test.ts` beside source
- **E2E**: In `e2e/tests/*.spec.ts`

### Test Patterns

- Use `describe`, `it`, `expect` from Vitest (globals enabled)
- Server API tests use `supertest` with the Express app from `server/test/setup.ts`
- Client utility tests are pure function tests — no React component rendering needed for utils
- Mock external dependencies (CLI spawning, file system) when testing server logic

### Tests MUST NOT spawn the real CLI binaries

Server tests must never spawn the real `claude`, `cursor-agent`, `gemini`, or `codex` CLIs. This is a hard rule, not a style preference.

**Why:** A real `claude` invocation holds ~250 MB RSS, takes seconds-to-minutes to settle, and — crucially — gets reparented to init if its parent test process exits before it finishes. Earlier this happened: tests that forgot to mock `child_process` left ~20 orphaned `claude` processes accumulating on the prod box, which eventually swap-thrashed the host into 83% I/O wait. We don't want that to be possible.

**How it's enforced:** the `agent-guardrails/no-real-cli-in-tests` lint rule fails a test that spawns one by name, and `server/test/setup.ts` stubs `CLAUDE_BIN` and friends and makes `child_process` throw on those names at runtime. Fix the test; don't defeat the guard.

**How to mock instead:**

- Tests that exercise a chat / heartbeat / multi-agent path: mock the wrapper module, not `child_process`. Example: `vi.mock('./heartbeat.js', () => ({ runClaude: vi.fn().mockResolvedValue('mocked') }));`
- Tests that need to assert on the spawn args themselves: mock `child_process` directly with `vi.mock('child_process', ...)` and inspect calls. See `server/heartbeat-run-claude-model.test.ts` for the pattern.
- Tests that need a fake CLI process behavior (stream events, exit codes): use a `MockProc` that implements `stdout`/`stderr`/`on('close')` rather than spawning a real binary.

### Tests MUST NOT hit a live deployment over the network

Server tests must never make a real network call to a live deployment (prod, staging, or any remote host). This is a hard rule, the network sibling of the CLI-spawn and DB-safety rails.

**Why:** A real request to a live URL can mutate prod data, trip rate limits, or page on-call, and it makes the suite flaky and network-dependent. A forgotten mock silently reaching `https://hub.example.com` in CI is exactly the failure this prevents.

**How it's enforced:** `server/test/setup.ts` calls `installTestNetworkGuard()` (from `server/test/network-guard.ts`), which wraps the global `fetch` so any call to a **non-loopback** host throws `LiveDeploymentNetworkError` immediately with a pointer to this rule. Only loopback targets (`127.0.0.0/8`, `localhost`, `::1` — what supertest and the preview health probes use) pass through. The guard re-wraps the true original `fetch` on every per-file setup, so a leaked mock from a prior file can't defeat it.

**How to mock instead:**

- Replace the global: `globalThis.fetch = vi.fn().mockResolvedValue(new Response('{}'))` (or `vi.stubGlobal('fetch', fetchMock)`). See `server/wiki-embeddings.test.ts` and `server/routes/transcribe.test.ts`.
- Or `vi.mock` the wrapper module that calls `fetch`, so the network layer never runs.
- A mocked `fetch` bypasses the guard entirely — that's the intended safe path.

**Escape hatch (do not use in committed tests):** `AGENT_HUB_ALLOW_TEST_NETWORK=1` disables the guard. Nothing in the repo sets it; it exists only for one-off local debugging.

### What to Test

- **New utility functions**: Unit test inputs/outputs and edge cases
- **New API endpoints**: Integration test with supertest (request → response)
- **Bug fixes**: Write a test that would have caught the bug before fixing it
- **Complex logic**: State machines, parsers, data transformations

### What NOT to Test

- Simple CRUD wiring with no logic (e.g., a route that just calls a prepared statement and returns the result)
- UI layout/styling (that's E2E territory)

## OpenAPI Schema Coverage — Every Route Needs a Zod Registration

Every `router.<verb>(...)` needs a `registry.registerPath(...)`, inline or in a sibling `server/routes/<name>.openapi.ts`, and the committed `docs/api/openapi.yaml` must match `npm run generate:openapi`. The Finalize `openapi` job runs `npm run check:openapi` (coverage ratchet against `scripts/openapi-coverage-baseline.json` plus freshness) and fails the run on a missing schema or a stale spec. Lowering a file's baseline allowance is welcome in any PR; the coverage script prints the patch. Wiki: `openapi-coverage-enforcement-zod-schema-lint`.

## Checks That Enforce Agent Rules

These fail with a message that says what to do instead. Fix the code; a comment that disables a guardrail rule is itself an error.
Every prompt and CLAUDE.md rule, classified by how it is enforced, is in `docs/agent-rule-enforcement.md`; add new enforceable rules there and to the mechanism it names, and new prose rules to `.agent-hub/rules/`.

| Rule                                                                                                     | Check                                                                   |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| client/mobile don't import server; shared imports none of them; no zero-delay `setTimeout` in components | ESLint `agent-guardrails/*` (`npm run lint`)                            |
| Server tests don't spawn real CLIs; CLI binary paths come from `server/config.ts`                        | ESLint `agent-guardrails/no-real-cli-in-tests`, `no-hardcoded-cli-path` |
| No ticket/PR/spec references in new comments; no em/en dashes in new client/mobile copy                  | `npm run check:added-lines` (added lines only, Finalize lint job)       |
| `.js` extensions on relative server imports                                                              | `tsc` with `nodenext` (`npm run typecheck`)                             |
| No `getDb`, `getStmts`, `currentDbHandle`, `getActiveOrgId`, `orgBroadcast` after `await`: `stayInOrg`   | ESLint `agent-guardrails/no-org-lookup-after-await`                     |
| No bare `npx tsc` in typecheck scripts                                                                   | `server/typecheck-scripts-hermetic.test.ts`                             |
| One branch per session, no direct push, no `--no-verify`                                                 | session git guard                                                       |
| Route schemas and fresh `openapi.yaml`                                                                   | Finalize `openapi` job                                                  |

## Development Notes

- The server is **TypeScript** (strict mode) running via `tsx` — no build/dist step needed
- Client, mobile, shared, electron, and e2e also use **strict TypeScript** (`tsc --noEmit` via `npm run typecheck`)
- All server source files are `.ts`
- Core types live in `server/types.ts` (DB row types, `Stmts`, `RouteDeps`, `Project`, `Agent`, stream events, etc.)
- The server runs as an ES module (`"type": "module"`)
- SQLite WAL mode enabled for concurrent access
- WebSocket handles chat streaming, cancellation, and real-time updates
- Agent configurations are stored in `server/agents.json` and auto-saved
- See `README.md` for general project documentation; this CLAUDE.md provides AI agent-specific guidance

## Finalize CI Runners (DinD — GHA parity)

ci.yaml jobs with `runs-on: ubuntu-24.04` execute inside **privileged DinD runner containers** — one container per job instance (matrix shard), each with its own inner `dockerd`. This matches GitHub Actions (one VM = one Docker daemon) so parallel E2E shards can all bind default ports (`8001`, `4300`) without collision.

### Runner image

- **Image**: `agent-hub/finalize-runner:ubuntu-24.04` (local dev) or `<registry>/agent-hub-finalize-runner:<tag>` (prod). `<registry>` is the `ECR_REGISTRY` GitHub Variable (default `public.ecr.aws/h9t4v7h0`), the one value CI, Terraform (`agent_hub_image_registry`) and the Hub host (`/etc/agent-hub/image-registry`) read; moving it is in `docs/deployment/ecr-registry-cutover.md`.
- **Build (local only)**: `server/finalize/runner/build.sh`
- **CI + deploy**: pushed alongside the server image on every merge to `main` (`.github/workflows/ecr-publish-rollout-docker-dev.yml`). EC2 user-data and `agenthub-server-run.sh` pull the runner on every Hub restart and set `FINALIZE_RUNNER_IMAGE_UBUNTU_24_04` on the Hub container.
- **ECR repos**: Terraform creates the server, runner and desktop repos where `manage_ecr_public_repositories = true` (prod), and the `agent-hub-ci-ecr-push` role in `ops/terraform/github-oidc.tf` may push to them (see `ops/terraform/ecr-public.tf`).
- **Formal-verify jobs**: the image ships a headless OpenJDK 21 JRE (`RUNNER_JRE_VERSION` in the Dockerfile) for TLC, used by this repo's `formal-verify` job and by any project's job from the bundled `create-formal-verification` skill. The skill's `install-jre.sh` (pinned Temurin, Linux x64) is the fallback on images or hosts without Java. A failed job prints a `::formal-verify-report::` line that Finalize renders as a counterexample trace (`server/formal/finalize-trace.ts`).

### How it works

- Agent Hub starts one long-lived runner per job: `docker run -d --privileged ... entrypoint.sh daemon`
- All steps in that job run via `docker exec` into the same container
- Nested `docker compose` talks to the **inner** daemon; Cypress hits `127.0.0.1` / `acme.localhost` inside the runner
- Job teardown: `docker rm -f -v` removes the runner and its inner graph volume

### Host requirements

- The Finalize host must allow **privileged** `docker run` from the Agent Hub process
- If Agent Hub itself runs in Docker, its container needs host docker access **and** permission to spawn privileged siblings
- **RAM**: recommend **16GB+** when running backend + frontend + 4 E2E shards concurrently (~6 inner dockerds). Tune `FINALIZE_MAX_PARALLEL_JOBS` (default 4) if needed
- **Disk**: inner compose images accumulate per job; repo scripts should `docker compose down -v`; outer `docker rm -v` clears the per-job graph volume

### Runner resource caps

Each job container gets `--cpus`, `--memory` and `--memory-swap` (equal to `--memory`, so no swap headroom), resolved in `server/finalize/runner-resource-profile.ts` and applied in the shared `buildStartJobContainerArgv` so local and remote runners cap the same way. The default tier comes from where the repo lives (`server/finalize/runner-repo-visibility.ts`): hosted on this Hub or public on GitHub gets 4 vCPU / 16 GB, private on GitHub or unknown gets 2 vCPU / 8 GB. Vitest sizes its worker count from this cap. The cap limits CPU count, not CPU speed; shard wall time depends mostly on the fleet instance type.

- `FINALIZE_RUNNER_RESOURCE_PROFILE`: `ubuntu-public`, `ubuntu-private`, `ubuntu-slim`, or `unconstrained` (no caps). Wins over visibility detection; unknown names fall back to the derived tier.
- `FINALIZE_RUNNER_CPUS`, `FINALIZE_RUNNER_MEMORY` (bytes or docker suffix like `16g`): override the profile.

**DinD is the only runner mode.** The legacy `FINALIZE_RUNNER_DOCKER_MODE=host-socket` hatch — which mounted the host `/var/run/docker.sock` into an ephemeral container per step and added `host.docker.internal` for port probes — was a privilege-escalation surface kept only for debugging, and has been removed. The env var is no longer read anywhere; setting it has no effect.

### Key files

- `server/finalize/job-container.ts` — job-scoped start / exec / stop
- `server/finalize/runner-exec-args.ts` — shared pure `docker run` / `docker exec` argv builders (parity seam)
- `server/finalize/runner-resource-profile.ts` — CPU/memory cap resolution
- `server/finalize/runner-image-versions.ts` — targeted Node/Docker/Compose/Buildx versions (mirrors the GitHub ubuntu-24.04 manifest; soft-pinned in the Dockerfile, drift-tested). Bump here + the Dockerfile ARGs together when GitHub updates the image.
- `server/finalize/runner/entrypoint.sh` — starts inner dockerd
- `server/docker/install-chromedriver.sh` — shared Chrome-for-Testing chromedriver installer (runner image: matches Google Chrome; server image: matches Playwright's pinned Chromium; never crosses the browser's major)

## Deployment

### Production Server (generic single-host topology)

- **Host**: configure per your environment (any Linux host with Node 22+; the original reference deployment was a single EC2 instance, but nothing in the app assumes EC2).
- **Nginx** reverse proxy on port 80 → localhost:3051
- **PM2** manages the Node.js process
- **Port 3051** is localhost-only — all external traffic goes through Nginx
- **Spawned CLI `AGENT_HUB_URL`**: the server injects `AGENT_HUB_URL` for child processes (skills, kanban scripts). It defaults to loopback; if tool sandboxes cannot reach `127.0.0.1`, set **`AGENT_HUB_AGENT_URL`** (or **`agentHubUrl`** in `config.json`) to a base those hosts can reach (often the same URL as **`AGENT_HUB_PUBLIC_URL`** / **`publicUrl`**, which is used automatically when set—including path prefixes so spawned CLIs hit the same `/api/...` namespace as OAuth redirects). See `resolveAgentHubApiBaseForSpawn` in `server/config.ts`.
- Deploy: `ssh → git pull → npm install && npm run build && (cd server && npm install) → pm2 start ecosystem.config.cjs` (or `pm2 restart agent-hub`). The API is TS (`tsx index.ts`); do not point PM2 at `index.js`.

### CORS — `ALLOWED_ORIGINS`

- Browser requests to the API are gated by an explicit origin allowlist in `server/cors-config.ts`.
- Set the `ALLOWED_ORIGINS` env var to a **comma-separated** list of origins (no trailing slash):
  - **Production** (`ecosystem.config.cjs`): `https://hub.example.com` — update to your real web-app URL before opening to users. Override per-deploy with `ALLOWED_ORIGINS=https://hub.your-domain pm2 restart agent-hub`.
  - **Dev** (`npm run dev`): defaults to `http://localhost:3050` (the Vite client) when the env var is unset. Override with `ALLOWED_ORIGINS=http://localhost:3050,http://localhost:4173 npm run dev:server` if needed.
- Requests with no `Origin` header (Electron desktop shell, React Native mobile, curl, server-to-server) are always allowed — only browsers enforce CORS.
- Unknown browser origins receive a normal HTTP response with **no** `Access-Control-Allow-Origin` header; the browser's SOP then blocks the response from reaching the caller.
- The public bug-report intake endpoint at `POST /api/bug-reports` keeps its own `Access-Control-Allow-Origin: *` via `server/routes/bug-reports.ts` (intentionally cross-origin, rate-limited).

### Rate limiting — `trust proxy` is coupled to the proxy topology

- `server/index.ts` sets `app.set('trust proxy', 'loopback')` so `req.ip` resolves via `X-Forwarded-For` from our local nginx (127.0.0.1). This is what lets the per-IP login / invite-accept rate limiters in `server/routes/auth.ts` see the real client IP.
- **If the topology ever changes** (moving behind AWS ALB, Cloudflare, or any non-loopback proxy), this value MUST be revisited. `'loopback'` will drop the forwarded IP outside 127.0.0.1 and per-IP limits will collapse to a single bucket (the edge proxy's IP). See the express docs on `trust proxy` for the hop-count / CIDR / `true` options.
