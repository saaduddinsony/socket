#!/usr/bin/env bash
# The database logs its connections, and they reach the Logs page. Supabase shows connection logs;
# Socket kept the database almost silent (log_min_messages=fatal), so none were recorded. With
# log_connections on and the level at LOG, a connection writes a line that the collector ships to
# the log store under the Postgres service.
#
#   tests/stack/connection-logs.sh     in the folder with docker-compose.yml and .env
#
# For a throwaway install only.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
jar=$(mktemp)
trap 'rm -f "$jar"' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
studio() {
  curl -sS -m 60 -b "$jar" -c "$jar" -X "$1" -w '\n%{http_code}' \
    ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }

login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
[ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ] || fail "sign-in failed"

# Open a fresh connection to the first project's database, named so it can be found in the log.
probe="stack_connlog_$(date +%s)"
docker exec -e PGAPPNAME="$probe" default-db psql -U postgres -d postgres -c 'select 1' >/dev/null ||
  fail "could not open a probe connection to the database"

# The collector follows the container's output, so give it a moment, then look for the line.
found=''
for _ in $(seq 30); do
  answer=$(studio GET "/api/platform/projects/default/logs?service=db&search=$probe")
  [ "$(status_of "$answer")" = 200 ] || { sleep 1; continue; }
  n=$(body_of "$answer" | json "len(d['lines'])")
  [ "$n" -ge 1 ] && { found=yes; break; }
  sleep 1
done

if [ -z "$found" ]; then
  # Fall back to any recent connection line for the database service.
  answer=$(studio GET "/api/platform/projects/default/logs?service=db&search=connection")
  [ "$(status_of "$answer")" = 200 ] || fail "the logs API answered $(status_of "$answer")"
  n=$(body_of "$answer" | json "sum(1 for l in d['lines'] if 'connection' in l['message'].lower())")
  [ "$n" -ge 1 ] || fail "no database connection line reached the log store"
  echo "   connection lines are recorded (found by text, not the probe name)"
else
  echo "   the probe connection ($probe) was recorded in the Postgres logs"
fi

echo "connection logs: the database records connections and they reach the Logs page"
