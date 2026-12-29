#!/usr/bin/env bash
# Restores a Postgres dump, switches off live connections, then runs the
# migrations and adds the test records. Replaces the database, also on a second run.
#
#   preview: step   APP_SERVICES="app worker" ALLOW_TEST_DATA=1 bash qa/load-postgres.sh tmp/qa.dump
#   seedCommand     ALLOW_TEST_DATA=1 bash qa/load-postgres.sh tmp/qa.dump
#
# The dump comes from: pg_dump -Fc --no-owner --no-privileges
# shellcheck disable=SC2016 # the db container expands these, not this script
set -euo pipefail
cd "$(dirname "$0")/.."

dump="${1:?usage: load-postgres.sh <dump file>}"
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
# User and database names come from the db container, so none are written here.
db() {
  docker compose exec -T db sh -euc 'export PGUSER="${POSTGRES_USER:-postgres}" name="${POSTGRES_DB:-${POSTGRES_USER:-postgres}}"; '"$1"
}

# A preview: stack is already running. Nothing may use the copy before it is switched off.
if [ "${#services[@]}" -gt 0 ]; then docker compose stop ${services[@]+"${services[@]}"}; fi
docker compose up -d --no-build db
# -h: while Postgres initializes, it answers on its socket but not on this address.
timeout 120 docker compose exec -T db sh -c 'until pg_isready -q -h 127.0.0.1; do sleep 1; done'

db 'dropdb --if-exists --force --maintenance-db=template1 "$name"
    createdb -T template0 --maintenance-db=template1 "$name"'
docker compose cp "$dump" db:/tmp/qa.dump
db 'pg_restore --exit-on-error --no-owner --no-privileges --jobs=4 -d "$name" /tmp/qa.dump'
db 'psql -q -v ON_ERROR_STOP=1 --single-transaction -d "$name"' <qa/switch-off.sql

app npm run db:migrate
app npm run db:seed

if [ "${#services[@]}" -gt 0 ]; then docker compose start ${services[@]+"${services[@]}"}; fi
