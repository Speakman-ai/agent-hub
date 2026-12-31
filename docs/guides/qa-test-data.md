# Test data for QA

Finalize QA starts the app at each tested commit with an empty database and uses it
in a browser. It can only test what the data allows. The project loads that data
itself, in its [`preview:` stack](deploy-yaml.md#preview) or with the dev server's
seed command. Agent Hub does not copy or store databases.

**Set up QA**, under "QA before push" on the Finalize CI page, starts an agent
session that does this for you. This page is what to know when you decide or review.

## Which data to use

| Data               | Use it when                                                             |
| ------------------ | ----------------------------------------------------------------------- |
| Seeded, small      | You start. A few records per main screen and a test login are enough.   |
| A production copy  | Migrations and screens depend on real shapes and sizes. Slower to load. |
| Generated at scale | You want production's size without its content.                         |

With a copy you still need a small seed on top, for the test login and for records in
the states a test needs.

## Before you use a production copy

A QA agent clicks through the app by itself. Switch these off right after the
restore, before the app starts:

- live payment, e-signing and accounting connections, and mail and SMS
- webhooks the app sends
- scheduled jobs, and work already waiting in a queue

Check the keys in the environment and those stored in the database. Whether to mask
personal data is up to the project: Agent Hub does not do it.

## When QA cannot test something

- **"Missing test data":** the records do not exist. The session that made the change
  is asked to add them to the seed. If the dev server has no seed command, an Admin
  has to set one first. When the QA agent sees the gap while it writes the cases, it
  asks right away, while the checks still run.
- **A login is refused:** the account is often not in the restored copy, or a start
  script resets its password.
- **The start is slow:** leave logs and old history out of the copy. Every tested
  commit waits for the restore.

## Commits that only add test data

By default every job runs again after such a commit. To run only the jobs it can
affect, commit `.agent-hub/test-data.yaml`:

```yaml
version: 1
paths: [db/seeds/**] # files that only hold test data
jobs: [seed-tests, typecheck, lint] # ci.yaml jobs that check those files
```

After a commit that changes nothing outside `paths`, Finalize runs only `jobs`,
reviews only that commit, and keeps the other jobs' passing results. The run's
summary lists them. A job that had not passed runs again too, and QA always tests the
new commit. List every job that tests, type-checks or lints the files: one that is
missing here does not see the commit. If a listed job does not exist, everything runs.

## Example scripts

For Postgres, MySQL and SQLite, with the details agents follow:
[`test-data.md`](../../server/default-skills/qa-setup/references/test-data.md) and
[`examples/`](../../server/default-skills/qa-setup/references/examples/).
