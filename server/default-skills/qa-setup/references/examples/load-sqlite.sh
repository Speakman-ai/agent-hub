#!/usr/bin/env bash
# Puts a copy of a SQLite database in place, switches off live connections, then
# runs the migrations and adds the test records. Replaces the database, also on a
# second run.
#
#   preview: step   APP_SERVICES="app worker" ALLOW_TEST_DATA=1 bash qa/load-sqlite.sh tmp/qa.sqlite
#   seedCommand     ALLOW_TEST_DATA=1 bash qa/load-sqlite.sh tmp/qa.sqlite
#
# The copy comes from: sqlite3 live.db "VACUUM INTO 'qa.sqlite'"
# (a plain copy of a file in use can be corrupt). In a preview: stack, bind-mount
# the folder of DATABASE_FILE into the app, for example ./data:/app/data.
set -euo pipefail
cd "$(dirname "$0")/.."

copy="${1:?usage: load-sqlite.sh <database copy>}"
file="${DATABASE_FILE:-data/app.sqlite}"
[ -s "$copy" ] || { echo "No database at $copy" >&2; exit 1; }
[ "${ALLOW_TEST_DATA:-}" = 1 ] || { echo "This replaces $file. Set ALLOW_TEST_DATA=1 to allow it." >&2; exit 1; }

# Compose services that use the database, the app first. Empty for a dev server,
# where the app is not in a container and has not started yet.
read -ra services <<<"${APP_SERVICES:-}"
# --no-deps: otherwise a stopped worker the app depends on would start again.
app() {
  if [ "${#services[@]}" -eq 0 ]; then "$@"; return; fi
  docker compose run --rm -T --no-deps -e ALLOW_TEST_DATA -e QA_ADMIN_PASSWORD "${services[0]}" "$@"
}

# A preview: stack is already running. Nothing may use the copy before it is switched off.
if [ "${#services[@]}" -gt 0 ]; then docker compose stop ${services[@]+"${services[@]}"}; fi

mkdir -p "$(dirname "$file")"
# A leftover -wal file would be applied to the new database.
rm -f "$file" "$file-wal" "$file-shm"
cp "$copy" "$file"
# The runner has python3, but no sqlite3 command.
{ echo 'BEGIN;'; cat qa/switch-off.sql; echo 'COMMIT;'; } | python3 -c '
import sqlite3, sys
sqlite3.connect(sys.argv[1]).executescript(sys.stdin.read())' "$file"

app npm run db:migrate
app npm run db:seed

if [ "${#services[@]}" -gt 0 ]; then docker compose start ${services[@]+"${services[@]}"}; fi
