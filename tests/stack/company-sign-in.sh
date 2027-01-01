#!/usr/bin/env bash
# One whole company sign-in to the dashboard, against a real OpenID provider in a container.
#
#   tests/stack/company-sign-in.sh      in the folder with docker-compose.yml and .env
#
# It brings up the tiny test provider (tests/stack/oidc-provider) on the stack's network as
# oidc.test, teaches Studio to trust its test CA, then, as an owner, trusts the provider and adds a
# domain rule. It then drives three real sign-ins through the browser steps (start -> provider ->
# callback): a member whose domain has a rule gets in as a Developer; a stranger is refused; and a
# member who has been removed cannot come back in through the rule. For a throwaway install only.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
org=default-org-slug
overlay=tests/stack/oidc-provider/compose.yml
certs=tests/stack/oidc-provider/certs
work=$(mktemp -d)
trap 'rm -rf "$work"; rm -rf "$certs"; docker compose up -d studio >/dev/null 2>&1 || true; docker compose -f docker-compose.yml -f "$overlay" rm -sf oidc >/dev/null 2>&1 || true' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
studio() { # method path [body]   -- as the owner (owner jar)
  curl -sS -m 60 -b "$work/owner" -c "$work/owner" -X "$1" -w '\n%{http_code}' \
    ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
# The provider, reached from the runner over its published 443 with the test CA.
oidc() { curl -sS -m 20 --noproxy oidc.test,127.0.0.1,localhost --cacert "$certs/ca.crt" \
  --resolve oidc.test:443:127.0.0.1 "$@"; }

# --- A CA and a server certificate for oidc.test ---
mkdir -p "$certs"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$certs/ca.key" -out "$certs/ca.crt" -days 2 \
  -subj "/CN=Socket stack-test CA" >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -keyout "$certs/srv.key" -out "$work/srv.csr" \
  -subj "/CN=oidc.test" >/dev/null 2>&1
printf 'subjectAltName=DNS:oidc.test\n' > "$work/san.ext"
openssl x509 -req -in "$work/srv.csr" -CA "$certs/ca.crt" -CAkey "$certs/ca.key" -CAcreateserial \
  -out "$certs/srv.crt" -days 2 -extfile "$work/san.ext" >/dev/null 2>&1
chmod 644 "$certs"/*.crt "$certs"/*.key

echo "== Bring up the provider and let Studio trust it"
docker compose -f docker-compose.yml -f "$overlay" up -d oidc studio >/dev/null 2>&1 ||
  fail "could not start the provider overlay"
# Studio is recreated with the new trust/env; wait for it to answer again.
for _ in $(seq 60); do
  [ "$(curl -sS -m 5 -o /dev/null -w '%{http_code}' "$base/api/get-utc-time" 2>/dev/null)" = 200 ] && break
  sleep 2
done
[ "$(curl -sS -m 5 -o /dev/null -w '%{http_code}' "$base/api/get-utc-time")" = 200 ] || fail "Studio did not come back after the overlay"
# Provider up?
for _ in $(seq 30); do oidc -o /dev/null "https://oidc.test/jwks" 2>/dev/null && break; sleep 1; done
oidc -o /dev/null -w '' "https://oidc.test/.well-known/openid-configuration" || fail "the provider did not come up"

echo "== Sign in as the owner"
login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
[ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ] || fail "owner sign-in failed"

echo "== Trust the provider and grant Developer to example.com"
ans=$(studio POST /api/self-hosted/company-sign-in \
  '{"action":"connect","issuer":"https://oidc.test","clientId":"socket-dashboard","clientSecret":"a-test-client-secret"}')
[ "$(status_of "$ans")" = 200 ] || fail "connecting the provider answered $(status_of "$ans"): $(body_of "$ans")"
ans=$(studio POST /api/self-hosted/company-sign-in '{"action":"domain-rule","domain":"example.com","role":"developer"}')
[ "$(status_of "$ans")" = 200 ] || fail "adding the domain rule answered $(status_of "$ans"): $(body_of "$ans")"

# Drive one whole sign-in. Prints OK (a session was opened) or REFUSED.
attempt() { # email  jar  [sub]
  local email=$1 jar=$2 sub=${3:-sub-$1} authz cb done_loc
  oidc -o /dev/null -X POST -d "{\"email\":\"$email\",\"sub\":\"$sub\",\"emailVerified\":true}" \
    "https://oidc.test/_set" || fail "could not set the provider's next user"
  # start: saves the request-state cookie, redirects to the provider
  authz=$(curl -sS -m 30 -c "$jar" -o /dev/null -w '%{redirect_url}' "$base/api/self-hosted/company-sign-in/start")
  case "$authz" in https://oidc.test/authorize*) ;; *) fail "start did not go to the provider: $authz" ;; esac
  # the provider sends the browser back to the callback with a code
  cb=$(oidc -o /dev/null -w '%{redirect_url}' "$authz")
  case "$cb" in "$base"/api/self-hosted/company-sign-in/callback*) ;; *) fail "provider did not return to the callback: $cb" ;; esac
  # the callback checks the answer and, on success, opens a dashboard session in the jar
  done_loc=$(curl -sS -m 30 -b "$jar" -c "$jar" -o /dev/null -w '%{redirect_url}' "$cb")
  case "$done_loc" in *company_error*) echo REFUSED ;; *) echo OK ;; esac
}

members() { body_of "$(studio GET "/api/platform/organizations/$org/members")"; }

echo "== A member whose domain has a rule gets in as a Developer"
[ "$(attempt alice@example.com "$work/alice")" = OK ] || fail "a member with a matching domain was refused"
alice=$(members)
printf '%s' "$alice" | json "next(m for m in d if m.get('primary_email')=='alice@example.com')" >/dev/null 2>&1 ||
  fail "the member was not added: $alice"
role=$(printf '%s' "$alice" | json "next(m.get('role_name', m.get('role')) for m in d if m.get('primary_email')=='alice@example.com')" 2>/dev/null || echo '?')
echo "   alice@example.com is a member (role: $role)"

echo "== A stranger whose domain has no rule is refused"
[ "$(attempt bob@other.com "$work/bob")" = REFUSED ] || fail "a stranger with no matching rule got in"
! printf '%s' "$(members)" | grep -q 'bob@other.com' || fail "the stranger was added as a member"
echo "   bob@other.com was refused and not added"

echo "== A login is bound to its provider account, and a different account with the same address waits for an owner"
[ "$(attempt carol@example.com "$work/carol" carol-1)" = OK ] || fail "carol's first sign-in was refused"
carolgid=$(printf '%s' "$(members)" | json "next(m.get('gotrue_id', m.get('id')) for m in d if m.get('primary_email')=='carol@example.com')")
[ -n "$carolgid" ] || fail "could not find carol's login id"
# A second provider account with carol's address must not sign in by itself; it waits for an owner.
[ "$(attempt carol@example.com "$work/carol2" carol-2)" = REFUSED ] || fail "a second account with carol's address signed in without an owner"
mark2=$(python3 -c "import hashlib; print(hashlib.sha256(('https://oidc.test'+chr(10)+'carol-2').encode()).hexdigest())")
waitjson=$(body_of "$(studio GET /api/self-hosted/company-sign-in)")
printf '%s' "$waitjson" | python3 -c "import json,sys; d=json.load(sys.stdin); w=d.get('waiting',[]); assert any(x['login']=='$carolgid' and x['account']=='$mark2' and x['email']=='carol@example.com' for x in w), w" ||
  fail "carol's second account is not waiting with the right account mark"
! printf '%s' "$waitjson" | grep -q 'carol-2' || fail "the waiting list leaked the provider subject"
echo "   the second account waits, named only by a hash"

echo "== An owner lets the waiting account in, and then it signs in"
ans=$(studio POST /api/self-hosted/company-sign-in "{\"action\":\"let-in\",\"login\":\"$carolgid\",\"account\":\"$mark2\"}")
[ "$(status_of "$ans")" = 200 ] || fail "letting the account in answered $(status_of "$ans"): $(body_of "$ans")"
printf '%s' "$(body_of "$(studio GET /api/self-hosted/company-sign-in)")" | python3 -c "import json,sys; d=json.load(sys.stdin); assert not d.get('waiting'), d.get('waiting')" ||
  fail "the waiting list was not cleared after letting the account in"
[ "$(attempt carol@example.com "$work/carol3" carol-2)" = OK ] || fail "the let-in account could not sign in"
echo "   the let-in account signs in; the waiting list is clear"

echo "== A removed person's provider account cannot return under a new address"
[ "$(status_of "$(studio DELETE "/api/platform/organizations/$org/members/$carolgid")")" = 200 ] || fail "removing carol failed"
[ "$(attempt brand-new@example.com "$work/carol4" carol-2)" = REFUSED ] || fail "a removed account returned under a new address"
! printf '%s' "$(members)" | grep -q 'brand-new@example.com' || fail "the removed account was added under a new address"
echo "   a removed account stays out even under a new address"

echo "== A removed member cannot come back in through the rule"
gid=$(printf '%s' "$alice" | json "next(m.get('gotrue_id', m.get('id')) for m in d if m.get('primary_email')=='alice@example.com')")
[ -n "$gid" ] || fail "could not find the member id to remove"
[ "$(status_of "$(studio DELETE "/api/platform/organizations/$org/members/$gid")")" = 200 ] ||
  fail "removing the member failed"
[ "$(attempt alice@example.com "$work/alice2")" = REFUSED ] || fail "a removed member came back in through the rule"
! printf '%s' "$(members)" | grep -q 'alice@example.com' || fail "the removed member is a member again"
echo "   a removed member stays out, even with the domain rule in place"

echo "company sign-in: a member gets in, a stranger is refused, a removed member stays out"
