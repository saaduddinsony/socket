#!/usr/bin/env bash
# Network bans, proven end to end against the running gateway: a banned address is turned away
# on every public path of the default project, another address is let through, unbanning
# restores it, the ban survives a gateway redeploy, a forged left-hand X-Forwarded-For entry is
# not believed, and a request from an untrusted source carrying that header is not believed.
#
#   tests/stack/network-bans.sh     in the folder with docker-compose.yml and .env
#
# It bans and unbans an address on the default project and puts the gateway's trusted-proxy
# setting back at the end. For a throwaway install only. NEVER run it on a server with real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
work=$(mktemp -d)
jar=$work/jar
trap 'cleanup' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
studio() {
  local method=$1 path=$2 body=${3:-}
  curl -sS -m 60 -b "$jar" -c "$jar" -X "$method" -w '\n%{http_code}' \
    ${body:+-H 'Content-Type: application/json' -d "$body"} "$base$path"
}
status_of() { tail -n 1 <<<"$1"; }
anon=$(env_value ANON_KEY)

BAN=203.0.113.5          # TEST-NET-3, public: safe to ban
OK=198.51.100.9          # TEST-NET-2, public: never banned
trusted_added=

cleanup() {
  # Put the trusted-proxy setting back if the untrusted-source test changed it.
  if [ -n "$trusted_added" ]; then
    sed -i '/^SOCKET_TRUSTED_IPS=/d' .env
    docker compose up -d kong >/dev/null 2>&1 || true
  fi
  # Leave no ban behind.
  studio DELETE /api/platform/projects/default/network-bans "{\"ips\":[\"$BAN\"]}" >/dev/null 2>&1 || true
  rm -rf "$work"
}

# A GET to the gateway from the database container, which sits on a private (trusted) network,
# carrying the X-Forwarded-For the real proxy would set. Prints the HTTP status code.
req() {
  local xff=$1 path=$2 code
  code=$(docker exec default-db bash -c '
    exec 3<>/dev/tcp/default-kong/8000 || exit 9
    printf "GET %s HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: %s\r\napikey: %s\r\nConnection: close\r\n\r\n" "$1" "$2" "$3" >&3
    head -n 1 <&3
  ' _ "$path" "$xff" "$anon" 2>/dev/null | awk '{print $2}')
  echo "${code:-000}"
}

# Wait until a banned request on /rest/v1/ reaches the wanted state (403 or not), after the
# gateway has had a moment to take the new configuration.
wait_rest() {
  local want=$1
  for _ in $(seq 30); do
    local code
    code=$(req "$BAN" /rest/v1/)
    if [ "$want" = banned ] && [ "$code" = 403 ]; then return 0; fi
    if [ "$want" = free ] && [ "$code" != 403 ] && [ "$code" != 000 ]; then return 0; fi
    sleep 1
  done
  fail "the gateway did not reach state '$want' for a banned request (last $(req "$BAN" /rest/v1/))"
}

# The public paths of the default project. REST, auth and storage are always there; graphql and
# realtime are checked only where the route exists (the allowed request is not a 404).
PATHS=(/rest/v1/ /auth/v1/settings /storage/v1/bucket /graphql/v1 /realtime/v1/)

login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
[ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ] || fail "sign-in failed"

echo "1. Ban $BAN on the default project"
answer=$(studio POST /api/platform/projects/default/network-bans "{\"ip\":\"$BAN\"}")
[ "$(status_of "$answer")" = 201 ] || fail "adding the ban answered $answer"
wait_rest banned

echo "2. The banned address gets 403 on every public path; $OK gets through"
for path in "${PATHS[@]}"; do
  allowed=$(req "$OK" "$path")
  banned=$(req "$BAN" "$path")
  if [ "$allowed" = 404 ]; then
    echo "   $path: no route here, skipped"
    continue
  fi
  [ "$banned" = 403 ] || fail "$path let the banned address through ($banned), expected 403"
  [ "$allowed" != 403 ] || fail "$path blocked $OK ($allowed), which is not banned"
  echo "   $path: banned 403, allowed $allowed"
done

echo "3. A forged left-hand X-Forwarded-For entry is not believed"
# The real client is the right-most untrusted entry (the proxy appends it last). A banned
# address on the left must not cause a block; a banned address on the right must.
left=$(req "$BAN, $OK" /rest/v1/)
[ "$left" != 403 ] || fail "a left-hand banned entry was believed ($left)"
right=$(req "$OK, $BAN" /rest/v1/)
[ "$right" = 403 ] || fail "a right-hand banned entry was not believed ($right)"
echo "   left-hand banned ignored ($left), right-hand banned blocked ($right)"

echo "4. Unbanning restores access"
answer=$(studio DELETE /api/platform/projects/default/network-bans "{\"ips\":[\"$BAN\"]}")
[ "$(status_of "$answer")" = 200 ] || fail "removing the ban answered $answer"
wait_rest free
echo "   $BAN reaches /rest/v1/ again"

echo "5. The ban survives a gateway redeploy"
answer=$(studio POST /api/platform/projects/default/network-bans "{\"ip\":\"$BAN\"}")
[ "$(status_of "$answer")" = 201 ] || fail "re-adding the ban answered $answer"
wait_rest banned
docker compose restart kong >/dev/null
for _ in $(seq 60); do curl -sS -m 5 -o /dev/null "$base/rest/v1/" 2>/dev/null && break; sleep 1; done
# A no-op unban triggers a resync, as a real redeploy's first project activity would.
studio DELETE /api/platform/projects/default/network-bans '{"ips":["198.51.100.250"]}' >/dev/null
wait_rest banned
echo "   still 403 after the gateway restarted"

echo "6. An untrusted source's X-Forwarded-For is not believed"
# Trust only a bogus address, so the database container becomes an untrusted source: Kong then
# ignores its X-Forwarded-For and judges by its real (not banned) address.
echo 'SOCKET_TRUSTED_IPS=10.255.255.255/32' >>.env
trusted_added=1
docker compose up -d kong >/dev/null
for _ in $(seq 60); do curl -sS -m 5 -o /dev/null "$base/rest/v1/" 2>/dev/null && break; sleep 1; done
studio DELETE /api/platform/projects/default/network-bans '{"ips":["198.51.100.250"]}' >/dev/null
code=000
for _ in $(seq 30); do
  code=$(req "$BAN" /rest/v1/)
  [ "$code" != 000 ] && break
  sleep 1
done
[ "$code" != 403 ] || fail "a forged header from an untrusted source was believed ($code)"
echo "   untrusted source's header ignored ($code), not 403"

echo "network bans: enforced on every public path, header trusted only from the proxy, kept over a redeploy"
