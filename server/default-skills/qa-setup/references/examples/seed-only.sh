#!/usr/bin/env bash
# Runs the migrations and adds the test records, without restoring anything.
# Works for any database, and keeps the records that are not its own.
#
#   preview: step   APP_SERVICES=app ALLOW_TEST_DATA=1 bash qa/seed-only.sh
#   seedCommand     ALLOW_TEST_DATA=1 bash qa/seed-only.sh
set -euo pipefail
cd "$(dirname "$0")/.."

read -ra services <<<"${APP_SERVICES:-}"
if [ "${#services[@]}" -gt 0 ]; then
  app() { docker compose run --rm -T --no-deps -e ALLOW_TEST_DATA -e QA_ADMIN_PASSWORD "${services[0]}" "$@"; }
else
  app() { "$@"; }
  # Needs a healthcheck on db that connects over TCP (-h 127.0.0.1). Remove this
  # line when the database is a file.
  docker compose up -d --wait db
fi

app npm run db:migrate
app npm run db:seed
