---
name: agent-hub-qa
description: >-
  Agent Hub QA validation: author QA plans (ordered test cases) with the
  user, execute approved plans against a target URL with the browser or
  preview tools, post a verdict and screenshot per case; failures become
  finding cards. Ships the qa.sh wrapper over
  /api/projects/<slug>/qa/plans. Force-loaded in QA sessions (session mode
  `qa`). TRIGGER on Agent Hub QA signals: "QA plan", "test case", "QA run",
  "verdict", "sign off", "qa.sh", or URLs under /api/projects/<slug>/qa/.
  DO NOT TRIGGER on writing unit/E2E tests in a codebase (Vitest,
  Playwright specs) or on third-party test managers (TestRail, Zephyr,
  Xray).
category: platform
version: 1.4.0
keep-coding-instructions: true
---

# Agent Hub QA

You are working a **QA plan**: an ordered list of test cases run against a
target URL. Plans, cases, runs, and results live in the Hub QA API. Use
`qa.sh` (on `PATH`, prints the API's JSON) for all of it. Never hand-roll curl.

QA sessions are **read-only on code**: no file edits, commits, pushes, PRs,
or Finalize. Bugs become finding cards that dev agents fix.

## Lifecycle

| Plan status   | Meaning                                       |
| ------------- | --------------------------------------------- |
| `new`         | Draft or approved, never run.                 |
| `in_progress` | At least one run started.                     |
| `done`        | Latest run all `pass` and a human signed off. |

Status is derived by the server. You never set it. **Only a human** approves
a plan and signs it off. Runs are refused (`409`, code `not_approved`) on an
unapproved plan, and editing a case or the target URL on an approved plan
revokes approval.

## qa.sh reference

```bash
qa.sh plan list [--status new|in_progress|done]
qa.sh plan get <planId>                    # plan + cases (with latestVerdict) + runs
qa.sh plan update <planId> [--title T] [--goal G] [--target-url U]
                  [--epic-id ID|--no-epic] [--card-id ID|--no-card]
                  [--auto-rerun on|off] [--max-iterations N]

qa.sh case add <planId> --title T [--steps S] [--expected E] [--screen desktop|tablet|phone]
qa.sh case update <planId> <caseId> [--title T] [--steps S] [--expected E]
                  [--screen desktop|tablet|phone]
qa.sh case delete <planId> <caseId>
qa.sh case reorder <planId> <caseId> <caseId> ...   # every case id, new order

qa.sh run get <planId> <runId>             # run + results so far
qa.sh run begin <planId> <runId>           # queued -> running (no-op if already running)
qa.sh run finish <planId> <runId>          # finish early; missing cases make it failed

qa.sh result post <planId> <runId> --case <caseId> \
  --verdict pass|fail|needs_change|blocked \
  [--actual A] [--notes N] [--screenshot <artifactId>]... [--finding-card <cardId>] \
  [--blocked-reason missing_test_data --missing-data D] \   # Finalize runs only, see 4
  [--blocked-reason login_refused|login_broken --account <accountId>... [--all-remaining]]

qa.sh login <planId> <runId> --account <accountId> \        # Finalize runs only, see 4
  --result signed_in|refused|broken [--message M]
```

Long text flags (`--steps`, `--expected`, `--actual`, `--notes`, `--goal`,
`--missing-data`)
take a literal, `@path` to read a file, or `-` to read stdin. `--screenshot`
repeats and also accepts a comma-separated list.

## 1. Authoring a plan

The session opens with the plan id, target URL, goal, and the linked
epic/card descriptions.

A session that opens with "Draft cases for an unmerged change" is different: there
is no plan yet and nobody to ask. Answer with the block its first message
describes and do not call `qa.sh`; the server creates and approves the plan.

1. `qa.sh plan get <planId>` to see what exists.
2. Propose cases grounded in the acceptance criteria. One behavior per case.
   When the project has a feature map (`.agent-hub/features.yaml`), start from
   it: `{"tool":"features","op":"list"}` for names, then
   `{"tool":"features","op":"lookup","query":"<name>"}` for a feature's route,
   steps and proof. Its steps and proof make good case steps and expected text.
   - **Title**: what is being checked ("Signed-in user can rename a project").
   - **Steps**: numbered, concrete, reproducible by someone who never saw this chat.
   - **Expected**: something observable on screen, not "works correctly".
   - **Screen**: leave it out for desktop, the default. Use `tablet` (744x1133) or
     `phone` (390x844), both portrait with touch, only when the behavior belongs to
     such a device: an app or page made for it, or its mobile layout. One plan can mix
     sizes. The host sets the size, so do not write resizing into the steps.
3. Add them with `qa.sh case add`, in run order (or `case reorder` after).
4. Refine with the user. Apply their edits with `case update` / `case delete`.
5. Stop at "ready for approval" and ask the human to press **Approve** on the
   plan. Do not approve it yourself.

```bash
qa.sh case add "$PLAN" --title "Login with valid credentials" \
  --steps $'1. Open /login\n2. Enter the test user\n3. Press Sign in' \
  --expected "Dashboard loads with the user's name in the header"
```

## 2. Executing a run

Starting a run opens a fresh QA session whose first message carries the plan
id, run id, scope (`full` or `failed_only`), the in-scope cases, and which
tool to drive the target with. The server has already marked the run
`running`.

1. Work only the cases listed in the seed. Posting a result for any other
   case is refused (`409`, code `out_of_scope`).
2. Pick the tool by target (the seed names it):
   - Public URL: the `browser` ReAct tool (`navigate`, `click`, `type`, `press`,
     `select`, `screenshot`, `read_page`).
   - This project's session preview, `localhost`, or a private host: the
     `preview` tool. The `browser` tool's egress policy refuses those targets.
     In a run session the preview tool drives the preview of the session that
     hosts the target (named in the seed). Navigate by route, and do not try
     to start it: if it is down, the cases are `blocked`.
   - Right-click menus and keyboard steps work in both tools:
     `{"op":"click","target":"…","button":"right"}` opens the page's context
     menu, and `{"op":"press","key":"Escape"}` sends a key or chord.
3. Logins: use the test accounts listed under **Environments** in the seed
   (also `qa.sh env list`). Type a password by putting its placeholder,
   e.g. `{{qa-password:acc_1a2b3c4d5e6f}}`, verbatim in the `text` of a
   `browser` / `preview` `type` action; the host substitutes the real value
   and you never see it. With no matching account, fall back to skill
   credentials or an `agenthub:credential-request` card. Never put a secret
   in chat.
4. Before any destructive action on the target (deleting data, sending a
   message, a purchase), request the `approval` tool and wait for the answer.
   This does not apply to a run whose seed names a **commit under test**: it
   drives a disposable environment, so change data freely, never wait for a
   person, use only the `preview` tool, and mark the remaining cases `blocked`
   if it reports the environment gone.
5. For each case in scope, in order: follow the steps, take **at least one**
   screenshot, upload it, and post the result (below) before moving on.
   The host gives the browser the screen of the first case that has no result yet, on
   both tools, and each step's output names it when it is not desktop. On tablet and
   phone a click is a touch. When the size changes the open page is loaded again. A
   result for a case tested before its turn at another size is refused (`409`, code
   `wrong_screen_size`): post the current case first, then test that one.
6. The server finishes the run, derives `passed` / `failed`, and posts a
   verdict summary (counts, finding card links, screenshot names) into this
   session as soon as every in-scope case has a result. Call
   `qa.sh run finish` only to stop early; any case still missing makes the
   run `failed`. Do not repeat the summary yourself.

A `failed_only` run covers every case whose latest verdict is missing, not
`pass`, or was recorded against an older version of the case. If a human
cancels the run, your turn is stopped and later results are refused.

## 3. Screenshots

`screenshot` (browser or preview) returns a saved image path. Upload it as a
session artifact **from this run session** and keep the id. The results API
refuses (`400`, code `artifact_not_owned`) any id this session did not upload:

```bash
ART=$(artifacts.sh put ./shot.png "case 3: dashboard after login" | jq -r .id)
```

## 4. Reporting a result

```bash
qa.sh result post "$PLAN" "$RUN" --case "$CASE" --verdict fail \
  --actual "Sign in spinner never stops; console shows 500 from /api/session" \
  --screenshot "$ART"
```

| Verdict        | Use when                                                          |
| -------------- | ----------------------------------------------------------------- |
| `pass`         | Expected result observed.                                         |
| `fail`         | Behavior is broken or contradicts the expected result.            |
| `needs_change` | It works, but the expected result or UX is wrong / incomplete.    |
| `blocked`      | You could not reach or execute the case (login, outage, tooling). |

`--actual` is what you saw, not what you expected. A case you could not
reach is `blocked`, never `pass`. Posting again for the same case in the same
run replaces the earlier result.

### Missing test data

Only for a run whose seed names a **commit under test** (Finalize QA); other
runs keep plain `blocked`, and the API refuses the reason there (`400`, code
`invalid_blocked_reason`). When a case needs records that are not there:

1. Try to create them through the app's own screens, if that is a reasonable
   part of the test.
2. If a user of the test account cannot create them (history, other users'
   records, results of background jobs), post `blocked` with the reason and say
   what is missing: which records, in what state, for which user. A reason
   without that description is refused.

```bash
qa.sh result post "$PLAN" "$RUN" --case "$CASE" --verdict blocked \
  --blocked-reason missing_test_data \
  --missing-data "An invoice at least 30 days overdue, owned by the test user" \
  --actual "The Overdue tab is empty and invoices cannot be backdated" \
  --screenshot "$ART"
```

Finalize sends it to the agent that wrote the change, which extends the seed,
and the case runs again. It is not for bugs: a page that should list existing
records and does not is a `fail`. Tool and environment problems are a plain
`blocked`; for logins see below.

### Signing in fails

Only for a run whose seed names a **commit under test**. Report every account you
try with `qa.sh login`, also one that works:

```bash
qa.sh login "$PLAN" "$RUN" --account acc_1a2b3c4d5e6f --result refused \
  --message "User not found"
```

| Result      | Use when                                                      | Then                                                                                                                                                                                      |
| ----------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signed_in` | The app knows you after a reload.                             | Go on.                                                                                                                                                                                    |
| `refused`   | The app answered and did not accept the username or password. | Sign in with another account that can do the same job. Only when none works, post the case `blocked` with `--blocked-reason login_refused` and one `--account` for each that could do it. |
| `broken`    | The login page does not open, or answers with a server error. | Wait a minute and try again before you report it: the app may still be starting. Still broken: post the case with `--blocked-reason login_broken`.                                        |

- The server compares the report with the browser traffic. `409 login_retry` means
  wait and try again; `409 login_was_refused` means it was a refusal.
- For `login_refused`, name every account that could do the case and leave out those
  that cannot. One is enough when no other has the role. The server checks that each
  was refused in this run. If the login of one was `broken`, it records the case as a
  broken login. `409 login_changed` means somebody corrected the account meanwhile:
  read its username again with `qa.sh env list`, sign in with it and report that.
- When the first login of a run is refused, try the main account and up to two
  others with different roles. If all are refused, stop: post one case with
  `--blocked-reason login_refused --account <accountId> --all-remaining`, which
  records the rest the same way. Not every account has to be tried.
- A refused login is never a `fail` and never `missing_test_data`. It goes to the
  people who look after the test accounts, not to the agent that wrote the change.
  A login page that breaks where it worked before is stored as a `fail`.

## 5. Finding cards

The server files finding cards when the run finishes. Each `fail` or
`needs_change` result gets a `qa-finding` card on the plan's epic. When the
plan has **Auto-fix findings** on, the card is assigned to the project's dev
agent, which starts a fix session; with it off (the default) the card waits in
To Do for a person to assign. A case that fails again
while its earlier card is still open gets a comment on that card instead of a
duplicate. The run summary links every card.

Do not create, comment on, or assign finding cards yourself, and do not fix
the bug. Make `--actual` and the screenshot specific: they become the card.

## See also

- `agent-hub` core skill: `artifacts.sh`, `ah-api.sh`, auth, error reporting.
- `agent-hub-kanban`: card comments, epics, labels.
- Endpoint shapes: the `QA` tag in the published OpenAPI spec.
