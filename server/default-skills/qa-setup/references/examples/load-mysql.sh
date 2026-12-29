#!/usr/bin/env bash
# Restores a MySQL dump, switches off live connections, then runs the
# migrations and adds the test records. Replaces the database, also on a second run.
#
#   preview: step   APP_SERVICES="app worker" ALLOW_TEST_DATA=1 bash qa/load-mysql.sh tmp/qa.sql.gz
#   seedCommand     ALLOW_TEST_DATA=1 bash qa/load-mysql.sh tmp/qa.sql.gz
#
# The dump comes from: mysqldump --single-transaction --set-gtid-purged=OFF <database> | gzip
# (without --databases, which would write the name of the live database into it).
# For a MariaDB image, use mariadb and mariadb-admin, and its MARIADB_* variables.
# shellcheck disable=SC2016 # the db container expands these, not this script
set -euo pipefail
cd "$(dirname "$0")/.."

dump="${1:?usage: load-mysql.sh <dump file>}"
[ -s "$dump" ] || { echo "No dump at $dump" >&2; exit 1; }
[ "${ALLOW_TEST_DATA:-}" = 1 ] || { echo "This replaces the database. Set ALLOW_TEST_DATA=1 to allow it." >&2; exit 1; }

# Compose services that use the database, the app first. Empty for a dev server,
# where the app is not in a container and has not started yet.
read -ra services <<<"${APP_SERVICES:-}"
# --no-deps: otherwise a stopped worker the app depends on would start again.
app() {
  if [ "${#services[@]}" -eq 0 ]; then "$@"; return; fi
  docker compose run --rm -T --no-deps -e ALLOW_TEST_DATA -e QA_ADMIN_PASSWORD "${services[0]}" "$@"
}
# The password and database name come from the db container, so none are written here.
db() { docker compose exec -T db sh -euc "export MYSQL_PWD=\"\$MYSQL_ROOT_PASSWORD\"; $1"; }

# A preview: stack is already running. Nothing may use the copy before it is switched off.
if [ "${#services[@]}" -gt 0 ]; then docker compose stop ${services[@]+"${services[@]}"}; fi
docker compose up -d --no-build db
# -h: while MySQL initializes, it answers on its socket but not on this address.
timeout 180 docker compose exec -T db sh -c 'until mysqladmin ping -h 127.0.0.1 --silent; do sleep 1; done'

db 'mysql -uroot -e "DROP DATABASE IF EXISTS \`$MYSQL_DATABASE\`; CREATE DATABASE \`$MYSQL_DATABASE\`"'
gunzip -c "$dump" | db 'mysql -uroot "$MYSQL_DATABASE"'
{ echo 'START TRANSACTION;'; cat qa/switch-off.sql; echo 'COMMIT;'; } | db 'mysql -uroot "$MYSQL_DATABASE"'

app npm run db:migrate
app npm run db:seed

if [ "${#services[@]}" -gt 0 ]; then docker compose start ${services[@]+"${services[@]}"}; fi
