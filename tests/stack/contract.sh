#!/usr/bin/env bash
# Runs the contract tests (conformance/) against the first project and against a project of its
# own, as an app that uses them would.
#
#   tests/stack/contract.sh      in the folder with docker-compose.yml and .env
#
# It needs Node 22. The tests make and drop tables, users and buckets, so this is for a
# throwaway install only. NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

here=$(cd "$(dirname "$0")/../.." && pwd)
base=${SOCKET_URL:-http://localhost:8000}
jar=$(mktemp)
trap 'rm -f "$jar"' EXIT
env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }
studio() { curl -sSf -m 60 -b "$jar" -c "$jar" -X "$1" ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"; }

step "Sign in, and make a project of its own with every service the tests use"
login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
studio POST /api/self-hosted/sign-in "$login" >/dev/null || fail "sign-in failed"
made=$(studio POST /api/platform/projects '{"name":"Contract","organization_slug":"default-org-slug"}') || fail "the project was not made"
ref=$(json "d['ref']" <<<"$made")
for attempt in $(seq 80); do
  [ "$(studio GET "/api/platform/projects/$ref/status" | json "d.get('status')" || true)" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 80 ] || fail "the project is not ready"
  sleep 4
done
studio PATCH "/api/platform/projects/$ref/services" '{"services":{"realtime":true,"images":true,"functions":true}}' >/dev/null
for attempt in $(seq 80); do
  sleep 4
  state=$(studio GET "/api/platform/projects/$ref/services" | json "(d.get('job') or {}).get('state')")
  [ "$state" = running ] || break
done
[ "$state" != failed ] || fail "the services of the project did not start"

step "Get what the tests need"
(cd "$here/conformance" && npx -y pnpm@10.24.0 install --frozen-lockfile --silent)
token=$(studio POST /api/platform/profile/access-tokens '{"name":"contract tests"}' | json "d['token']")

person=$(env_value DASHBOARD_USERNAME)
password=$(env_value DASHBOARD_PASSWORD)

contract() { # name, address, public key, service key, more for the test runner
  step "$1"
  (cd "$here/conformance" && SOCKET_URL=$2 SOCKET_ANON_KEY=$3 SOCKET_SERVICE_KEY=$4 \
    SOCKET_ACCESS_TOKEN=$token SOCKET_DASHBOARD_USERNAME=$person SOCKET_DASHBOARD_PASSWORD=$password \
    npx -y pnpm@10.24.0 test ${5:+"$5"}) ||
    fail "$1: an app that keeps to the contract would notice a difference"
}
contract "The first project keeps to the contract" "$base" "$(env_value ANON_KEY)" "$(env_value SERVICE_ROLE_KEY)"
keys=$(studio GET "/api/platform/projects/$ref/connection")
# Sign in with Socket belongs to the server, and it answers only so many apps in an hour
contract "So does a project of its own" "$base/projects/$ref" \
  "$(json "d.get('anon_key') or d['anonKey']" <<<"$keys")" "$(json "d['service_role_key']" <<<"$keys")" \
  '--exclude=tests/sign-in.test.mjs'
studio DELETE "/api/platform/projects/$ref" >/dev/null
