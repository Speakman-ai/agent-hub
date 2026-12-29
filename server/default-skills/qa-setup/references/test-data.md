# Test data for QA

For setting up QA, and for adding records that Finalize QA reported as missing.
In the second case read "Add data for a feature", then what you need of the rest.

## Which data

- **Seeded:** a few records per main entity. Enough to start with, and quick to load.
- **A production copy:** when migrations and screens depend on real shapes and
  sizes. It needs everything under "Restore a copy", and it is slower.
- **Generated at scale:** when size matters but a copy is not wanted. Extend the
  seed with a loop and fixed values, and insert in batches.

A copy still needs a seed on top: it has no QA login, and few records in the state
a test needs.

## Examples

In `examples/` beside this file. Copy what you need to `qa/` in the project, then
adapt the service name `db`, the two npm commands and the table names. The header of
each script shows how to call it from a `preview:` step and from `seedCommand`.

| File               | Does                                                          |
| ------------------ | ------------------------------------------------------------- |
| `seed-only.sh`     | Migrations, then the seed. Any database.                      |
| `load-postgres.sh` | Restore, `switch-off.sql`, migrations, seed                   |
| `load-mysql.sh`    | The same for MySQL                                            |
| `load-sqlite.sh`   | The same for a SQLite file                                    |
| `switch-off.sql`   | Cuts a copy off from live services                            |
| `seed.mjs`         | The records: login, relative dates, states only jobs can make |

The scripts call `docker compose` without `-f`. In a `preview:` step the compose file
is already set. For a dev server, set `COMPOSE_FILE` in `devServer.env` if it is not
the default one.

Write the seed in the project's own language. What matters in `seed.mjs` is what it
checks and how it creates records.

`ALLOW_TEST_DATA=1` keeps the scripts from replacing a developer's or a live
database. Set it only in the step or the seed command, never in the app's settings.

## Restore a copy

Order: **stop the app, restore, switch off, migrate, seed, start the app.** The steps
of a `preview:` stack run after `docker compose up`, so by then the app and its
workers are running. The scripts stop them first.

**Getting it there.** Never commit the dump. Download it right before the script,
with a read-only login kept in the project secrets, for example
`aws s3 cp "$QA_DUMP_URL" tmp/qa.dump` (the runner has the AWS CLI). List the
secrets under `secrets:` or in `secretKeys`.

**Switching off.** A QA agent clicks through the app by itself, so nothing in the
copy may reach a real service or a customer:

- payments, e-signing and accounting, and also mail and SMS
- webhooks the app sends
- scheduled jobs, and work already waiting in a queue

Look in both places: keys in the environment (use test keys or none) and keys or
tokens stored in database rows (`switch-off.sql`). Leave the scheduler service out of
the compose file if the app has one.

## What goes wrong

- **The login is not in the data.** Accounts from a seed do not exist in a copy that
  replaces the database. In one project this blocked 25 of 26 cases. Create the
  accounts in the seed that runs last, and look each one up in the database that was
  really loaded.
- **Passwords are reset at start.** Some start scripts give every user the same
  password. Read the entrypoint. Then save that password for the account, or leave
  the QA accounts out of the reset.
- **Data only the system creates:** finished jobs, imports, history, records of other
  users. QA cannot make these in the app and asks for them most. Create them by
  calling the service the job itself calls. A row written by hand often lacks what
  belongs to it.
- **A state that does not last.** A worker finishes a waiting job before QA looks. Make
  it due tomorrow, or keep the worker from taking it.
- **Dates go stale.** Count from now, and stay clear of limits: 45 days ago for
  "older than 30 days", not 30.
- **The start takes too long.** Every tested commit pays for it, and a step or seed
  command is ended after 30 minutes. Leave out the rows of logs, audit trails and old
  history when you make the dump (`pg_dump --exclude-table-data=audit_log`; with
  mysqldump, `--ignore-table` and a second dump with `--no-data`), and keep only
  recent rows of the largest tables.

## Add data for a feature

1. Find what runs last after the restore and the migrations: a `preview:` step, a
   service in the compose file, or the end of the seed command. Follow it to the
   script that writes records.
2. Add the records there, looked up by a fixed key. A second run adds nothing twice, and
   puts their dates and states back. Do not edit the dump: the next one replaces it.
3. Keep the records that are there. Other cases use them.
4. If a migration on this branch adds a column, set it in the seed. Rows from the copy
   only have what the migration gives them.
5. Run the script twice, if you can, and commit it with the feature.
