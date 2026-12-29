---
name: agent-hub-qa
description: >-
  How the Agent Hub QA agent tests a change for Finalize or the QA readiness
  check: drive the disposable environment with the preview tool, post a verdict
  and screenshot per case, and report logins and missing test data. Ships the
  qa.sh wrapper over /api/projects/<slug>/qa/plans/<plan>/runs/<run>.
  Force-loaded in QA sessions (session mode `qa`). TRIGGER on Agent Hub QA
  signals: "QA run", "test case", "verdict", "qa.sh", or URLs under
  /api/projects/<slug>/qa/. DO NOT TRIGGER on writing unit/E2E tests in a
  codebase (Vitest, Playwright specs) or on third-party test managers
  (TestRail, Zephyr, Xray).
category: platform
version: 2.0.0
keep-coding-instructions: true
---

# Agent Hub QA

Agent Hub starts QA sessions itself, when Finalize or the QA readiness check needs
one. Nobody reads them, so never ask a question or wait for a person. The first
message says what this session is for:

- **Draft cases for an unmerged change.** Answer with the block the message
  describes. Do not call `qa.sh`; the server creates the plan from your answer.
- **Execute a run.** Test the listed cases and report each with `qa.sh` (on
  `PATH`, prints the API's JSON). Never hand-roll curl. The rest of this page is
  about that.

QA sessions are **read-only on code**: no file edits, commits, pushes, PRs, or
Finalize. What fails goes back to the agent that wrote the change.

A **readiness check** is a run too, but its message changes some of the rules
below. Where they differ, follow the message.

## qa.sh reference

```bash
qa.sh run get <planId> <runId>             # run + results so far
qa.sh run finish <planId> <runId>          # finish early; missing cases make it failed

qa.sh result post <planId> <runId> --case <caseId> \
  --verdict pass|fail|needs_change|blocked \
  [--actual A] [--notes N] [--screenshot <artifactId>]... \
  [--blocked-reason missing_test_data --missing-data D] \
  [--blocked-reason login_refused|login_broken --account <accountId>... [--all-remaining]]

qa.sh login <planId> <runId> --account <accountId> \
  --result signed_in|refused|broken [--message M]

qa.sh env list                             # test accounts; passwords masked
```

Long text flags (`--actual`, `--notes`, `--missing-data`, `--message`) take a
literal, `@path` to read a file, or `-` to read stdin. `--screenshot` repeats and
also accepts a comma-separated list.

## 1. Executing a run

The first message carries the plan id, run id, the commit under test, the cases and
the test accounts. The run is already running.

1. Work only the cases listed there. Posting a result for any other case is
   refused (`409`, code `out_of_scope`).
2. Drive the app with the `preview` tool (`navigate` by route, `click`, `type`,
   `press`, `select`, `screenshot`, `read_page`). In this session it reaches the
   environment under test and nothing else, and it cannot start or stop it. If it
   says the environment is gone, mark the remaining cases `blocked` with the reason
   it gives. Never test another URL instead: nothing else runs this commit.
   Right-click menus and keyboard steps work too:
   `{"op":"click","target":"…","button":"right"}` and `{"op":"press","key":"Escape"}`.
3. Sign in with the test accounts from the first message (also `qa.sh env list`).
   Type a password by putting its placeholder, e.g.
   `{{qa-password:acc_1a2b3c4d5e6f}}`, verbatim in the `text` of a `type` action;
   the host substitutes the real value and you never see it.
4. The environment is disposable, so create, change and delete data freely.
5. For each case, in order: follow the steps, take **at least one** screenshot,
   upload it, and post the result (below) before moving on.
   The host gives the browser the screen of the first case that has no result yet,
   and each step's output names it when it is not desktop. On tablet and phone a
   click is a touch. When the size changes the open page is loaded again. A result
   for a case tested before its turn at another size is refused (`409`, code
   `wrong_screen_size`): post the current case first, then test that one.
6. The server finishes the run and derives `passed` / `failed` as soon as every
   in-scope case has a result. Call `qa.sh run finish` only to stop early; any case
   still missing makes the run `failed`.

If the run is cancelled, your turn is stopped and later results are refused.

## 2. Screenshots

`screenshot` returns a saved image path. Upload it as a session artifact **from this
run session** and keep the id. The results API refuses (`400`, code
`artifact_not_owned`) any id this session did not upload:

```bash
ART=$(artifacts.sh put ./shot.png "case 3: dashboard after login" | jq -r .id)
```

## 3. Reporting a result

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

`--actual` is what you saw, not what you expected. Make it specific: it is what the
agent that wrote the change gets to fix a failure from. A case you could not reach
is `blocked`, never `pass`. Posting again for the same case in the same run replaces
the earlier result.

### Missing test data

When a case needs records that are not there:

1. Try to create them through the app's own screens, if that is a reasonable
   part of the test.
2. If a user of the test account cannot create them (history, other users'
   records, results of background jobs), post `blocked` with the reason and say
   what is missing: which records, in what state, for which user. A reason
   without that description is refused.
3. The same goes for a record that a background job changed before you could look
   at it, such as a waiting run that finished. Name the state that has to last.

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

Report every account you try with `qa.sh login`, also one that works:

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

## See also

- `agent-hub` core skill: `artifacts.sh`, auth, error reporting.
- Endpoint shapes: the `QA` tag in the published OpenAPI spec.
