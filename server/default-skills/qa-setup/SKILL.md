---
name: qa-setup
description: >-
  Guided walkthrough that gets a project ready for Finalize QA, where a QA
  agent tests each change in a running copy of the app before it is pushed.
  Triggered by "Set up QA" in project settings or POST .../qa-setup/wizard.
  Reuses or creates the environment, adds an idempotent seed, creates test
  accounts, runs the readiness check until the project is testable, then offers
  to turn QA on in advisory mode. Also for a session asked to add test data that
  Finalize QA reported as missing (references/test-data.md). DO NOT TRIGGER on
  testing a change (agent-hub-qa) or on unit and E2E tests in a codebase.
category: platform
version: 1.2.0
keep-coding-instructions: true
---

# QA setup

**Only asked to add missing test data?** Read `references/test-data.md` and ignore
the rest of this page.

Before a change is pushed, Agent Hub can start the app at that exact commit, on
an empty database, and have a QA agent test the change in a browser. Your job is
to make that possible for this project and to prove it with the readiness check,
which does it for real.

The person should have little to do: answer a few questions, then review one
normal change.

- **Ask at most three questions**, with an `agenthub:ask` block and the
  recommended answer first. Never ask what the repository or the draft answers.
  Turning QA on (step 7) counts as one.
- Make the smallest change that works. This is a start, not a complete demo.
- Settings that weaken security apply only to the QA environment, never to
  production settings.

The first message has the draft: what Agent Hub found. `ah-api.sh` is on your
`PATH` and handles the address and login. `$PROJECT_ID` and
`$AGENT_HUB_SESSION_ID` are set. On `401` stop and report it. On `403`, say what
was refused and that an Admin of this Hub can do it, under Previews or
"QA before push" on the Finalize CI page. Do not work around either.

## 1. Does QA apply?

QA uses a web browser. `webInterface.found` is a guess, and `null` means the
files do not settle it, so look before you decide.

- **No pages a person opens** (a library, a CLI, an API without pages, a
  mobile-only app): tell the person that QA does not apply and why. Record it,
  so it is not offered again, and stop here:

  ```bash
  ah-api.sh POST "/api/projects/$PROJECT_ID/qa-setup/complete" \
    -d '{"notApplicable":"This is a library without a web interface."}'
  ```

- **No code yet.** `empty` is about the project folder, which can be behind the
  default branch, so look in your worktree. If that has no app either, say that
  setup makes sense once there is one, and stop. Record nothing.

## 2. Environment

QA boots the first of these that exists:

1. `preview`: the `preview:` compose stack from `.agent-hub/deploy.yaml` or the
   saved Deployments settings.
2. `devServer`: the saved dev server config. In QA it runs `buildCommand`, then
   `seedCommand`, then `startCommand`, on a fresh checkout.

**Keep what is there.** Change it only when the check shows a problem.

If there is neither, follow the `dev-server-setup` skill with
`devServerScan` as its draft. Load it if you do not see its text. Take its steps
from the README to "Persist, then verify", but settle the start command, ports
and variables from the repository instead of asking. Skip its "Finish" section:
no `wizard-complete` and no `close-card`.

Settle `environment.gaps` too. `no_qa_agent`:
`ah-api.sh POST "/api/projects/$PROJECT_ID/qa/agent"`. `browser_tools_off`: the
person turns on browser tools for the QA agent on the Agents page.

## 3. Test data

`references/test-data.md` has example scripts for Postgres, MySQL and SQLite, and
what went wrong in other projects. Read it before you write or change a script
that loads data.

`dumps` lists files that hold or restore a database dump. If the environment
already restores one, check that live payments, webhooks and scheduled jobs are
off in it. The seed then runs after the restore and the migrations, and adds only
what the copy lacks: the test accounts, and records in the states tests need.

Find how the project creates records today: `seedCommands` and `dataSources`, then
its models. Extend an existing seed rather than adding a second one. Write it with
the project's own models, services or factories, not raw SQL. The seed:

- runs on an empty database and is safe to run twice. Look records up by a fixed
  key, create what is missing, and put dates and states back.
- uses fixed values, no random ones, and dates relative to today.
- has a few records per main entity, with the relations the screens need, and in
  each list at least one long or unusual value: a long name, an accent or
  apostrophe, an empty optional field.
- refuses to run in production, or cannot be reached from there.

If the app needs no database, skip this step.

Commit the seed and wire it in:

- **Dev server:** set `seedCommand`. It has to start the database, run the
  migrations and load the data. Session previews never run it. Send the whole
  config, because fields you leave out are removed:
  `ah-api.sh POST "/api/projects/$PROJECT_ID/dev-server/setup-apply" -d '{"devServer":{...}}'`.
- **`preview:` stack:** add it to a script that already runs after the migrations,
  or as a new entry in `steps` (format: `deploy-setup` skill). If the stack is in
  the saved Deployments settings, `.agent-hub/deploy.yaml` is not read; tell the
  person what to add there.

Run the seed twice against an empty local database, if you can, before you check.

## 4. Test accounts

One account per main role, usually an admin and a normal user. None if the app
has no login. The administrator is the main account (a person can mark another
one): the readiness check fails when it is refused. Up to four others are tried
too, and one that is refused shows as a warning to fix.

Never write a password into the chat, a file or a commit, and never print one.
Choose for each account:

- **New account (default):** name a secret, and Agent Hub generates the password.
  The seed reads it from the environment variable of the same name and creates
  the login with it. The name must start with `QA_`.

  ```bash
  ah-api.sh POST "/api/projects/$PROJECT_ID/qa-setup/accounts" -d '{"accounts":[
    {"label":"Admin","username":"qa-admin@example.com","passwordSecret":"QA_ADMIN_PASSWORD"}]}'
  ```

  The secret is added to the dev server's `secretKeys`; keep it there when you
  save that config again. A `preview:` stack has to list it under `secrets:`, and
  a command that runs inside a container needs it passed on
  (`docker compose exec -e QA_ADMIN_PASSWORD ...`). Without the variable the seed
  skips the account or stops with a clear message. It has no default password.

- **An account the seed already creates with a fixed development password:** send
  that as `"password"`.
- **An account that only exists in a restored dump:** check that it is in there, and
  that nothing resets its password at start. The person knows its password. Ask with an `agenthub:credential-request` block, then send
  `"passwordFrom":{"requestId":"...","field":"password"}`. Agent Hub reads it from
  the card; do not fetch it yourself.

## 5. Main screens

QA opens up to six main screens. Without a feature map it finds them through the
app's navigation. If `featureMap` is false, add `.agent-hub/features.yaml` with
three to six main screens, from the routes in the code:

```yaml
version: 1
features:
  - id: orders
    name: Orders
    route: /orders
    steps: [Click Orders in the sidebar]
    proof: [The list shows the seeded orders]
```

## 6. Check, fix, repeat

Commit first: only committed work is checked.

```bash
ah-api.sh POST "/api/projects/$PROJECT_ID/qa/readiness" \
  -d "{\"sessionId\":\"$AGENT_HUB_SESSION_ID\"}"
```

It takes several minutes. **Tell the person it is running and end your turn.** Do
not poll or sleep: Agent Hub starts your next turn with the result
(`"wakesSession": true` in the answer).

The result says what failed and the next step for it. Fix that, commit, and check
again. Two causes are easy to misread as a wrong password, because QA opens the
app over plain HTTP at an address that changes every time:

- `secure_cookie`: the session cookie is marked `Secure`, so the browser drops
  it.
- `allow_list`: the app only accepts fixed hosts or origins.

Make these an environment variable whose default keeps today's behavior, and set
it only in `devServer.env` or the preview compose file.

`could_not_check` is trouble with the machines, not with the project. Change no
code for it and check again. Stop when the message tells you to, or when a fix
needs something you do not have. Then say what works, what is in the way, and who
can settle it.

## 7. Offer to turn it on

Once the result is "Testable", tell the person in a few lines what you added, and
that generated data is enough to start. Data like production's is worth adding
later, because it shows migrations and screens real amounts and odd values. It is
optional.

If `qaMode` is already on, skip the question and send `"turnOn":true`. Otherwise
ask whether to turn QA on in advisory mode (recommended). Advisory means failures
go back to the agent to fix, and a push is never held back. Say when it happens:
**not now, but when this session's changes are merged.** Agent Hub then turns it
on by itself and notifies them, or tells them why it could not. If the project
passed before you changed anything, it is turned on right away.

Send the answer:

```bash
ah-api.sh POST "/api/projects/$PROJECT_ID/qa-setup/complete" -d '{"turnOn":true}'
```

`409 qa_not_ready` means that the last check is not of this commit and these
settings, or did not pass. Go back to step 6. Commit everything before the last
check: a later commit needs a new one.

Give the person the `message` from the answer. If you committed changes, also
tell them to press **Finalize Code Changes** to review and ship them.

## When unattended

Applies only when the first message of the session says **Unattended run**. In
every other session ignore this section and ask as described above.

Nobody answers. Use none of the three questions, no credential card, and never
call `complete`. Each point where the steps ask or hand back has this default
instead. Record each one with its evidence.

| Point | Decide like this |
| --- | --- |
| Step 1, does QA apply | Look for routes that render pages. None: stop with `not_applicable`. No app yet: `no_code`. |
| Step 2, environment | Keep it. A `no_qa_agent` gap you fix with the call above; `browser_tools_off` stops with `missing_input`. |
| Step 3, existing dump | Use it only if the environment restores it already. Otherwise seed generated data. Do not ask for data like production's; list it under `undecided`. |
| Step 3, what to seed | The entities the main screens list, a few records each. Extend an existing seed. |
| Step 4, roles | One administrator and, if the code has a lower role, one normal user. No accounts when there is no login. |
| Step 4, passwords | Always `passwordSecret`, so Agent Hub generates them. A fixed development password only if the seed in the repository has it already. An account that exists only in a dump: seed another one. |
| Step 5, main screens | The routes in the main navigation, three to six. |
| Step 6, check | The same: commit, start the check, end your turn without a record. The result starts your next turn. |
| Step 7, turn QA on | Agent Hub turns it on in advisory mode once this work is merged, unless it is on already. Record that. |

End with the setup record once the check says "Testable" for your last commit.
Stop when the result message tells you to stop: `app_does_not_boot` when the app
does not start, `missing_secret` when it needs a value nobody stored, else
`missing_input` with the gap the check named.
