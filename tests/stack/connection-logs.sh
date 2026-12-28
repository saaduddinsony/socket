#!/usr/bin/env bash
# The database records its connections, and they reach the Logs page, without noise or secrets.
# Supabase shows connection logs; Socket kept Postgres almost silent (log_min_messages=fatal), so
# none were recorded. With the level at LOG and log_connections on, a real login is recorded, the
# every-few-seconds health-check probes are dropped by the collector, and pg_cron's command (which
# can hold a key) is not logged at all.
#
#   tests/stack/connection-logs.sh     in the folder with docker-compose.yml and .env
#
# For a throwaway install only.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
jar=$(mktemp)
marker="connlog_$(date +%s)"
trap 'docker exec default-db psql -U postgres -d postgres -c "SELECT cron.unschedule('"'"'secret_'"$marker"''"'"')" >/dev/null 2>&1 || true; rm -f "$jar"' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
studio() {
  curl -sS -m 60 -b "$jar" -c "$jar" -X "$1" -w '\n%{http_code}' \
    ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
dbq() { docker exec default-db psql -U postgres -d postgres -tAc "$1"; }
count() { # service, search -> number of matching log lines
  local a; a=$(studio GET "/api/platform/projects/default/logs?service=$1&search=$2")
  [ "$(status_of "$a")" = 200 ] || return 1
  body_of "$a" | json "len(d['lines'])"
}

login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
[ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ] || fail "sign-in failed"

# 1. A real login is recorded. Open a named connection and find its "connection authorized" line.
probe="probe_$marker"
docker exec -e PGAPPNAME="$probe" default-db psql -U postgres -d postgres -c 'select 1' >/dev/null ||
  fail "could not open a probe connection"
found=''
for _ in $(seq 30); do
  n=$(count db "$probe" || echo 0)
  [ "${n:-0}" -ge 1 ] && { found=yes; break; }
  sleep 1
done
[ -n "$found" ] || fail "the probe connection was not recorded in the Postgres logs"
echo "   a real login is recorded ($probe)"

# 2. The health check connects every few seconds; its pre-auth "connection received" lines must be
# dropped, so they neither bury the real records nor fill the store. Give a couple of probes time.
sleep 6
received=$(count db "connection%20received" || echo 0)
[ "${received:-0}" = 0 ] || fail "pre-auth 'connection received' noise reached the store ($received lines)"
echo "   the health-check connection noise is filtered out"

# 3. A cron job's command can hold a key; it must never appear in any log. Schedule one that runs
# every minute with a made-up key, wait for a run, and check the key is nowhere.
key="SECRETKEY_$marker"
dbq "SELECT cron.schedule('secret_$marker', '* * * * *', \$\$SELECT 'Authorization: Bearer $key'\$\$)" >/dev/null ||
  fail "could not schedule the probe cron job"
# Wait past a minute boundary so the job runs at least once.
leaked=no
for _ in $(seq 80); do
  n=$(count "" "$key" || echo 0)
  [ "${n:-0}" -ge 1 ] && { leaked=yes; break; }
  sleep 1
done
docker exec default-db psql -U postgres -d postgres -c "SELECT cron.unschedule('secret_$marker')" >/dev/null 2>&1 || true
[ "$leaked" = no ] || fail "a cron job's key appeared in the logs"
echo "   a cron job's key never reached any log"

echo "connection logs: real logins recorded, health-check noise dropped, cron commands and their keys kept out"
