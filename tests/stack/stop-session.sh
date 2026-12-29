#!/usr/bin/env bash
# The query-stop never reaches Socket's own connections. The dashboard lists the project's
# database sessions and marks which may be stopped; Socket's own service connections (PostgREST
# as authenticator, Realtime, the pipelines, the admin roles) must be marked unstoppable AND the
# stop-session route must refuse them even when a process number is handed to it directly.
#
#   tests/stack/stop-session.sh     in the folder with docker-compose.yml and .env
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

# The sessions of the first project's database.
answer=$(studio GET "/api/platform/database/default/observability-stats?section=connections")
[ "$(status_of "$answer")" = 200 ] || fail "listing sessions answered $(status_of "$answer")"
sessions=$(body_of "$answer")

# There must be Socket's own connections, and every one of them must be marked unstoppable.
own=$(echo "$sessions" | json "sum(1 for s in d['sessions'] if not s['stoppable'])")
[ "$own" -ge 1 ] || fail "no unstoppable (Socket-owned) sessions were listed"
open=$(echo "$sessions" | json "','.join(str(s['pid']) for s in d['sessions'] if s['stoppable'] and (s['username'] in ('authenticator','supabase_admin','supabase_auth_admin','supabase_storage_admin','supabase_realtime_admin') or s['applicationName'].startswith(('socket','realtime','PostgREST','pg_net','Logflare'))))")
[ -z "$open" ] || fail "these connections of Socket could be stopped: $open"
echo "   $own session(s) marked unstoppable"

# Hand the route a Socket-owned process number directly: it must refuse, not stop it.
# One that stays open, such as PostgREST's: the dashboard's own come and go with each question.
pick=$(echo "$sessions" | json "next((repr([s['pid'], s['startedAt'], s.get('queryStartedAt')]) for s in d['sessions'] if not s['stoppable'] and s['username'] in ('authenticator', 'supabase_auth_admin')), 'None')")
[ "$pick" != None ] || fail "could not pick an unstoppable session to try"
pid=$(python3 -c "import sys; v=eval(sys.argv[1]); print(v[0])" "$pick")
started=$(python3 -c "import sys; v=eval(sys.argv[1]); print(v[1])" "$pick")
body=$(python3 -c 'import json,sys; print(json.dumps({"pid": int(sys.argv[1]), "startedAt": sys.argv[2], "how": "session"}))' "$pid" "$started")
stop=$(studio POST "/api/platform/database/default/stop-session" "$body")
# The route answers 200 with stopped:false, or a 4xx that names Socket; never stopped:true.
case "$(status_of "$stop")" in
  200)
    [ "$(body_of "$stop" | json "d.get('stopped')")" = False ] ||
      fail "the route stopped a Socket-owned connection (pid $pid)"
    ;;
  4*) body_of "$stop" | grep -qiE "socket|not allowed|cannot" || fail "unexpected refusal: $(body_of "$stop")" ;;
  *) fail "stop-session answered $(status_of "$stop"): $(body_of "$stop")" ;;
esac
echo "   the route refused to stop Socket's own connection (pid $pid)"

echo "query stop: Socket's own connections are unstoppable and the route refuses them by process number"
