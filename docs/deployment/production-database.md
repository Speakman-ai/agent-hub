# Databases of production apps

One PostgreSQL instance on Amazon RDS holds the databases of all self-running projects' apps, one database and login per app. The Hub makes, restores and removes them. Off by default:

1. Terraform: `enable_production_database` creates the instance, its network and a bucket for last backups (`ops/terraform/production-database.tf`). It needs `enable_production_pool`.
2. The Hub: new databases need `productionPoolEnabled`, the switch of the production hosts. Databases that exist are looked after either way.

With Terraform off nothing is created and nothing is scheduled. With it on and no app, the Hub makes no call to AWS.

## What an app gets

An app gets a database when it is first started in production. Its address reaches it as the variable `DATABASE_URL`, which the compose file has to pass on, usually with the preview's own database as the default:

```yaml
services:
  web:
    environment:
      DATABASE_URL: ${DATABASE_URL:-postgres://app:app@db:5432/app}
```

A service that names only its own `db` container keeps using that one, whose data does not last in production. The page says so for each such service. A `DATABASE_URL` in the secrets of the production environment is used instead of the Hub's.

While the service has no room for another app, a new app is not built. It waits, because a version built without a database would use that `db` container and lose its data at the next start. The Hub's Owners are told.

The address goes to the app and nowhere else:

- Production images are built on the CI fleet, which runs code agents wrote. A build gets a placeholder that resolves nowhere. The real address is put in when a production host takes the start job (`startPlan`).
- It is in no secret store. Pull request, QA and deploy jobs, sessions and previews cannot read it, also when an environment is made with a copy of production's variables.
- The Hub stores the password encrypted and sends the server only a SCRAM verifier, so it is in no server log.

The address has no `sslmode`, and the server accepts connections with and without TLS. Several common clients refuse Amazon's certificate unless the app ships Amazon's CA, so with TLS forced an app that works in its preview would fail in production. The connection stays inside the VPC, between the production hosts and the database's own subnets. An app that wants TLS can turn it on with [Amazon's bundle](https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem). The Hub itself always uses TLS and checks the certificate.

## Separation

| Layer                                                                                                    | Where                        | What it stops                                                                         |
| -------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------- |
| `PUBLIC` loses all rights on each database before it accepts its first connection                        | `production-database-sql.ts` | Any role connecting to any database, which is PostgreSQL's default                    |
| The Hub's admin owns the database, the app only the schema `public`                                      | `production-database-sql.ts` | An app letting others in, or lifting its connection limit                             |
| The app's roles can create no roles or databases and are members of no other app's role                  | `production-database-sql.ts` | An app widening its rights                                                            |
| After creation the server is asked what each role can reach. The app gets no address until that is right | `isolationProblems`          | A default or a manual change nobody expected                                          |
| 15 connections per login, 35 per database, 2 GiB of temporary files per connection                       | SQL, parameter group         | One app starving the others                                                           |
| 60 seconds per statement and per idle transaction                                                        | SQL                          | Forgotten queries. These two are defaults an app can change for itself, not a barrier |
| No extension that reaches other servers or AWS                                                           | parameter group              | An app using the server as a way out                                                  |
| Security group: only the production hosts' group and the Hub's                                           | `production-database.tf`     | CI runners, which run pull request and QA environments, and everything else           |
| Two subnets with no route out; no public address                                                         | `production-database.tf`     | Reaching it from the internet, and data leaving through it                            |

Names of databases and roles are visible to every role on a PostgreSQL server and cannot be hidden. They are random and say nothing about the project. What is inside a database is visible only from inside it.

The admin password is made and changed every seven days by RDS and kept in Secrets Manager. The Hub reads it each time it signs in. It is in no `.env`, no Terraform state and no variable a session gets. The right to read it belongs to the Hub's instance role, like the Hub's other rights, so whoever can use that role on the Hub's machine can read it.

## Backups, and what can be restored

RDS keeps `production_database_retention_days` (14) of backups and transaction logs. **RDS restores the whole instance and nothing smaller, always to a new instance.** So a restore of one app works like this:

1. A temporary instance is restored as of the second that was asked for, private and in the same security group.
2. It gets a new admin password, since it has the one of that time.
3. The app's database is copied from it, as the app's own role, into a new database on the shared instance.
4. The temporary instance is deleted. That also happens when a step failed, and is tried until AWS says that it is gone. A new database that could not be filled is dropped in the same way. Both are on record before they are created, so none is ever left behind unknown.

What that gives:

- **How exact:** any second in the last 14 days, up to about five minutes ago. RDS stores its transaction logs every five minutes.
- **How long:** the restore of an instance takes from minutes to over an hour, plus the copy. It is given up after four hours.
- **What it costs:** one Single-AZ instance of the same class for that time, plus its storage.

The other way would have been a daily `pg_dump` per app. It restores in minutes without an instance, but only to the time of a dump, so up to a day of data would be lost. The card asks for the rows that existed at a point in time, so that was not chosen. An instance per app was not needed.

A person restores in the project settings, under Database. The app goes on using its current database until an Admin presses **Use this one**, and then until it is next started. The page shows both until that start, and a later restore to a time in between reads the database the app was still writing to. The old database is kept until somebody deletes it. An app can have two databases besides the one it uses. Agents are refused all of this.

### The restore drill

Once a week the Hub restores the newest backup to one temporary instance. On it, for one app after the other, it signs in as that app, copies the app's database into a new one with the same step a real restore uses (`copyOver`: the same role, `pg_dump` and `pg_restore` and arguments), reads every row of every table in both, compares them, and drops the new one. A last backup uses the same `pg_dump` arguments, so what would stop it stops the drill as well. Then the instance is deleted. One instance serves all apps, so its cost does not grow with their number: about an hour or two of one Single-AZ instance per week.

Compared are the names of the tables, and per table the number of rows and one checksum over all of them. The checksum does not depend on the order of the rows, which a restore does not keep. That is also why it covers all rows and not a sample: the first thousand rows of a copy can be other ones. Large objects, sequences and materialized views are restored but not compared.

It fails for an app when the restore fails, a table cannot be read in full, the restored database is not the same, or the database is empty although the app had tables. The temporary instance has the disk size of the live one and needs free room for the largest database; without it the drill fails and says so. Which database to look for, and whether it had tables, is fixed when the drill starts. It fails for all when the newest backup was over an hour old. The project's owner is told, the Setup list shows the database as failing, and it runs again after a day instead of a week. `listRestoreDrillResults(projectId, from, to)` gives the results to the operations report.

### Row-level security

A table with `FORCE ROW LEVEL SECURITY` hides rows from the role that owns it, and `pg_dump` then fails instead of leaving rows out. For the copy, that one setting is taken off on the temporary instance and put back on the restored database. For a last backup it is taken off once the app is shut out, and the statements that put it back are stored beside the backup. The policies are never changed, no role gets around them, and nothing is taken off on a database an app is using. The drill does the same and reads with `row_security = off`, which fails where a row would be hidden.

The alternative was a role of the Hub that sees through policies (`BYPASSRLS`). It was not chosen:

- Only a superuser or a role that has `BYPASSRLS` can give it. AWS lists the master user's attributes without it and does not say that it can be given.
- The attribute holds in every database of the server, so one leaked password would open all apps. The way chosen adds no role: an app's own role reads only that app's database.
- It is not enough for a complete backup: `pg_dump` also needs rights on every table and large object.

`pg_dump --enable-row-security` is no way either: it leaves out hidden rows without an error.

What the app's role does not own still stops a copy and a last backup: an app that turns off its role (`SET ROLE NONE`) and then creates a table or a large object makes it its login's. The drill fails for such an app and names the object.

### Deleted projects

The app is shut out, a last `pg_dump` goes to the bucket, and only then are its databases and roles dropped. If the backup cannot be made, nothing is dropped, the Hub tries again and its Owners are told. The backup is deleted after `production_database_final_backup_days` (30); a rule of the bucket removes it a week later if the Hub could not. RDS's own backups hold the data for up to 14 days as well.

To bring one back, an operator restores `final/<org>/<project>/<name>.dump` with `pg_restore --no-owner --no-privileges` into a database of a new project. If there is a file of the same name with `.after.sql`, run it afterwards as the owner of the tables.

## Storage

PostgreSQL has no limit per database. The Hub measures every app each hour, shows the size, and tells the owner at 80% and at 100% of `production_database_app_storage_gib` (5). Nothing is stopped at the limit.

Refusing writes was left out on purpose. The setting for it (`default_transaction_read_only`) can be undone by the app, so it would take revoking `INSERT` and `UPDATE` on every table and giving them back later, which can break an app half way through a request. The instance grows by itself up to `production_database_storage.max`, which Terraform requires to hold all apps at their limits.

## Passwords

Each app has two logins and one role that owns its data, which both act as. A change sets a new password on the login that is not in use and gives that one to the app at its next start. The old login works until no running copy of the app has it, and is then closed. No copy loses its connection. A second change has to wait for that.

## Migrations

`migrate` in `.agent-hub/deploy.yaml` names the command ([guide](../guides/deploy-yaml.md)). It is part of starting a version: the production host runs it in the image of that commit, signed in as the app, before any container of that version exists. When it fails nothing of the version starts, the page shows the version as unhealthy with `migration_failed` and the output, and a version that already runs is not touched. So a deploy that switches traffic only to a version that is live stops at a failed migration. `productionMigrationOf(instanceId)` says how it went.

It runs once per commit and database. Moving to another machine or starting the last version again does not repeat it, also after the app used another database in between. A restored database has had the migrations its source had at the time it was restored to, so only later ones run on it. That a migration went through is on record until its database is deleted and no restore can go back to it any more; versions of the app come and go without changing it. A failed one is recorded as failed and runs again with the next start of that commit.

A migration that ended is reported also when the Hub gave the start up meanwhile. If its machine is lost before it could say how it ended, or the Hub heard of its end only after the time a restore goes to, it is not known to have gone through and is run again. So a migration should stand being run twice, as the usual tools do by keeping their own list. One version at a time holds the right to migrate a database, from before its start is queued until the migration ended; another one waits for it. Once a machine took the start, only that machine can end it: with its result, with a report that nothing of the start runs there, or by being gone. A machine that is cut off from the Hub may still reach the database, so its silence never ends it. If a version waits for a machine that stays silent, end that machine in the EC2 console. Statements have no time limit there, for clients that read `PGOPTIONS`. The old version runs during a migration, so a migration has to leave it working.

A migration holds its machine's agent until it ends, so other apps on that machine are not started meanwhile. They keep running.

## Checking it by hand

The tests use a stand-in for RDS and PostgreSQL. What only a real instance can prove needs a person, an account for tests, and two throwaway self-running projects `a` and `b` with an app that writes a row per visit:

1. **Off is off.** In `ops/terraform`, `terraform plan` with `enable_production_database = false` shows no change.
2. **Create.** Turn it on, apply, and start both apps. Settings, Database shows **Ready** for each within a few minutes, and both apps write and read rows.
3. **Separation.** Open a shell in the container of app `a`. With its `DATABASE_URL`, `SELECT datname FROM pg_database` lists names only. Connecting with the same login to the other `app_` database and to `postgres` answers `permission denied for database`. `CREATE ROLE x` and `CREATE DATABASE x` are refused.
4. **Network.** From a CI runner and from a pull request environment, `nc -zv -w 5 <endpoint> 5432` times out. From a container on a production host it connects. `env` in the pull request environment has no `app_` name in it.
5. **Restore.** Note the time, wait a minute, delete all rows of app `a`, wait ten minutes, and restore to the noted time. The app still shows no rows. Press **Use this one**, start the app again, and the rows are back. The RDS console shows no `-restore-` instance any more.
6. **Drill.** Within a day of creating the first database, Last restore test shows **Passed** with the number of rows, "and restored the same to a new database". Do it with a table that hides its rows: `ALTER TABLE t ENABLE ROW LEVEL SECURITY; ALTER TABLE t FORCE ROW LEVEL SECURITY; CREATE POLICY p ON t USING (false);`. The app then counts 0 rows in it, and the drill and the restore of step 5 still have them all. After the restore, `relforcerowsecurity` in `pg_class` is true for the table in both databases. `SELECT rolname FROM pg_roles WHERE rolbypassrls` lists no `app_` role. To see a failure, take `rds:RestoreDBInstanceToPointInTime` from the Hub's role before the next drill: the owner gets a notice and the Setup list shows **Failing**.
7. **Migration.** Add a `migrate` command that creates a table and start the latest commit: the table is there and the app is live. Change it to `exit 1`, commit and start again: the page shows **Unhealthy** with `The migration ended with exit code 1.`
8. **Password.** Press **Change password** with the app under load. It keeps answering, also while a new version is started, and afterwards the old address is refused.
9. **Failover.** Reboot the instance with failover in the RDS console. Both apps answer again within a few minutes.
10. **Delete.** Delete project `a`. Its database and roles are gone within a few minutes, app `b` is untouched, and the bucket has one file under `final/`. `pg_restore --list` reads it.

## Turning it on

1. Check that `10.0.154.0/24` and `10.0.155.0/24` are free, and that the account may have three more DB instances (the default is 40 per region).
2. Set `enable_production_pool` and `enable_production_database` to true and apply. `terraform init -backend=false && terraform test` plans it with no account. The Hub's settings are not secret, so the release sync brings them.
3. Machines of the pool that already run keep a firewall without the database in it. End them one at a time; new ones have it.
4. The Hub's image has `pg_dump`, `pg_restore` and Amazon's certificates. A Hub that does not run in it needs PostgreSQL 17 client tools and the bundle at `/usr/local/share/agent-hub/rds-global-bundle.pem`.

Turning it off is refused by `deletion_protection` on purpose. If the Hub's `orgs.db` is ever lost while a restore runs, look for instances named `-restore-`: nothing else would delete them.

## Sources

Read on 2026-12-30.

- [Restoring to a specified time](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_PIT.html): always a new instance; logs are stored every five minutes
- [RestoreDBInstanceToPointInTime](https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_RestoreDBInstanceToPointInTime.html): groups left out become the defaults, so all are given; a managed password cannot be asked for with PostgreSQL
- [Restoring from a snapshot](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_RestoreFromSnapshot.html): a backup is of the entire instance, not of one database
- [Backup retention](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html): up to 35 days
- [Passwords in Secrets Manager](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-secrets-manager.html): changed every seven days
- [TLS with PostgreSQL](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html): forced by default from version 15
- [Quotas](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_Limits.html)
- [Default rights](https://www.postgresql.org/docs/17/ddl-priv.html): `PUBLIC` may connect to every new database
- [Role attributes](https://www.postgresql.org/docs/17/role-attributes.html): a role can change its own timeouts; what a role that creates others may do with them
- [CREATE DATABASE](https://www.postgresql.org/docs/17/sql-createdatabase.html), [pg_dump](https://www.postgresql.org/docs/17/app-pgdump.html): one database, consistent while in use, not older than the server; an error, not missing rows, where a policy hides some
- [Row security](https://www.postgresql.org/docs/17/ddl-rowsecurity.html): `FORCE` also binds the owner; `row_security = off` is an error and no way around
- [CREATE ROLE](https://www.postgresql.org/docs/17/sql-createrole.html): who can give `BYPASSRLS`
- [rds_superuser](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Appendix.PostgreSQL.CommonDBATasks.Roles.rds_superuser.html) and [master user](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.MasterAccounts.html): the attributes of the admin
