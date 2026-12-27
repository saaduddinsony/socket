#!/usr/bin/env bash
# The ways to sign in that the dashboard can switch on, each one used for real on a running
# server: a hook, passkeys, this server as the login of another app, company SSO, a sign-in
# provider added by its address, and tokens of another service on the data API.
#
#   tests/stack/sign-in.sh          in the folder with docker-compose.yml and .env
#
# It changes the sign-in settings of the default project and puts them back at the end. For a
# throwaway install only. NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
work=$(mktemp -d)
jar=$work/jar
trap 'rm -rf "$work"' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
studio() {
  local method=$1 path=$2 body=${3:-}
  curl -sS -m 60 -b "$jar" -c "$jar" -X "$method" -w '\n%{http_code}' \
    ${body:+-H 'Content-Type: application/json' -d "$body"} "$base$path"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
sql() { docker exec -i default-db psql -U supabase_admin -d postgres -qAt -v ON_ERROR_STOP=1 "$@"; }
anon=$(env_value ANON_KEY)
service=$(env_value SERVICE_ROLE_KEY)
auth() {
  local method=$1 path=$2 body=${3:-} bearer=${4:-$anon}
  local key=$anon
  # The gateway lets nobody but the service key to the administration of users
  [[ $path != /admin/* ]] || key=$bearer
  curl -sS -m 30 -X "$method" -w '\n%{http_code}' -H "apikey: $key" -H "Authorization: Bearer $bearer" \
    ${body:+-H 'Content-Type: application/json' -d "$body"} "$base/auth/v1$path"
}
save() {
  local answer
  answer=$(studio PATCH "/api/platform/auth/default/config$2" "$1")
  [ "$(status_of "$answer")" = 200 ] || fail "saving $1 answered $answer"
}
# The Auth service reads new settings within seconds, not at once
wait_until() {
  local what=$1; shift
  for _ in $(seq 30); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
  fail "$what"
}
claim() { python3 -c 'import base64,json,sys; p=sys.argv[1].split(".")[1]; print(json.loads(base64.urlsafe_b64decode(p+"="*(-len(p)%4))).get(sys.argv[2],""))' "$1" "$2"; }

login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
[ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ] || fail "sign-in failed"
answer=$(studio GET /api/platform/auth/default/config)
[ "$(status_of "$answer")" = 200 ] || fail "reading the settings answered $answer"
body_of "$answer" >"$work/before"
value_before() { json "json.dumps(d['$1'])" <"$work/before"; }

mail=signin$RANDOM$RANDOM@example.com
echo "== A hook adds something to every token"
sql -c "create or replace function public.stack_check_hook(event jsonb) returns jsonb language sql stable as
  \$\$ select jsonb_set(event, '{claims,stack_check}', '\"yes\"') \$\$;
  grant execute on function public.stack_check_hook to supabase_auth_admin;
  revoke execute on function public.stack_check_hook from authenticated, anon, public;"
save '{"MAILER_AUTOCONFIRM":true,"DISABLE_SIGNUP":false}' ''
save '{"HOOK_CUSTOM_ACCESS_TOKEN_ENABLED":true,"HOOK_CUSTOM_ACCESS_TOKEN_URI":"pg-functions://postgres/public/stack_check_hook"}' /hooks
wait_until "sign-up never worked without a confirmation" \
  sh -c "curl -sf '$base/auth/v1/settings' -H 'apikey: $anon' | grep '\"mailer_autoconfirm\":true' | grep -q '\"disable_signup\":false'"
answer=$(auth POST /signup "{\"email\":\"$mail\",\"password\":\"a-long-password-1\"}")
[ "$(status_of "$answer")" = 200 ] || fail "signing up answered $answer"
hooked() {
  answer=$(auth POST '/token?grant_type=password' "{\"email\":\"$mail\",\"password\":\"a-long-password-1\"}")
  user_token=$(body_of "$answer" | json "d['access_token']")
  [ "$(claim "$user_token" stack_check)" = yes ]
}
wait_until "the hook never ran" hooked
hooked
echo "the token of a user carries what the function added"

echo "== Passkeys"
save '{"PASSKEY_ENABLED":true,"WEBAUTHN_RP_ID":"localhost","WEBAUTHN_RP_DISPLAY_NAME":"Check","WEBAUTHN_RP_ORIGINS":"http://localhost:3000"}' ''
passkeys() { answer=$(auth POST /passkeys/registration/options '{}' "$user_token"); [ "$(status_of "$answer")" = 200 ]; }
wait_until "a passkey can't be registered" passkeys
passkeys
[ "$(body_of "$answer" | json "(d.get('options') or d)['rp']['id'] if 'rp' in (d.get('options') or d) else (d.get('options') or d)['publicKey']['rp']['id']")" = localhost ] ||
  fail "the registration names another site: $answer"
answer=$(auth POST /passkeys/authentication/options '{}')
[ "$(status_of "$answer")" = 200 ] || fail "signing in with a passkey answered $answer"
echo "a signed-in user may register one, and anyone may begin to sign in with one"

echo "== This server as the login of another app"
save '{"SITE_URL":"http://localhost:3000","OAUTH_SERVER_ENABLED":true,"OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION":true,"OAUTH_SERVER_AUTHORIZATION_PATH":"/allow"}' ''
register() {
  answer=$(curl -sS -m 30 -X POST -w '\n%{http_code}' -H 'Content-Type: application/json' "$base/auth/v1/oauth/clients/register" \
    -d '{"client_name":"Check","redirect_uris":["http://localhost:4000/back"],"token_endpoint_auth_method":"none","grant_types":["authorization_code","refresh_token"],"response_types":["code"]}')
  [ "$(status_of "$answer")" = 201 ]
}
wait_until "an app can't register itself" register
client=$(body_of "$answer" | json "d['client_id']")
verifier=$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')
challenge=$(python3 -c 'import base64,hashlib,sys; print(base64.urlsafe_b64encode(hashlib.sha256(sys.argv[1].encode()).digest()).decode().rstrip("="))' "$verifier")
place=$(curl -sS -m 30 -o /dev/null -w '%{redirect_url}' \
  "$base/auth/v1/oauth/authorize?response_type=code&client_id=$client&redirect_uri=http%3A%2F%2Flocalhost%3A4000%2Fback&code_challenge=$challenge&code_challenge_method=S256&state=xyz&scope=email%20profile")
case $place in http://localhost:3000/allow\?authorization_id=*) ;; *) fail "the app's own page is not where a person is asked: $place" ;; esac
request=${place#*authorization_id=}
answer=$(auth GET "/oauth/authorizations/$request" '' "$user_token")
[ "$(status_of "$answer")" = 200 ] || fail "reading what the app asks answered $answer"
answer=$(auth POST "/oauth/authorizations/$request/consent" '{"action":"approve"}' "$user_token")
[ "$(status_of "$answer")" = 200 ] || fail "saying yes answered $answer"
code=$(body_of "$answer" | json "d['redirect_url']" | sed 's/.*[?&]code=\([^&]*\).*/\1/')
answer=$(curl -sS -m 30 -w '\n%{http_code}' "$base/auth/v1/oauth/token" -d grant_type=authorization_code \
  -d "code=$code" -d "client_id=$client" -d "code_verifier=$verifier" --data-urlencode 'redirect_uri=http://localhost:4000/back')
[ "$(status_of "$answer")" = 200 ] || fail "the app got no token: $answer"
app_token=$(body_of "$answer" | json "d['access_token']")
answer=$(curl -sS -m 30 -w '\n%{http_code}' -H "Authorization: Bearer $app_token" "$base/auth/v1/oauth/userinfo")
[ "$(body_of "$answer" | json "d['email']")" = "$mail" ] || fail "the app sees another person: $answer"
echo "an app registers, a person says yes, and the app learns who it is"

echo "== Company sign-in (SAML)"
save '{"SAML_ENABLED":true}' ''
metadata() { curl -sf -m 10 "$base/auth/v1/sso/saml/metadata" | grep -q EntityDescriptor; }
wait_until "the server's own SAML description never showed up" metadata
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/idp.key" -out "$work/idp.crt" -days 2 -subj /CN=idp 2>/dev/null
body=$(python3 - "$work/idp.crt" <<'P'
import json, sys
cert = "".join(line.strip() for line in open(sys.argv[1]) if "CERTIFICATE" not in line)
print(json.dumps({"domains": ["stack-check.example"], "metadataXml": f'''<?xml version="1.0"?>
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example/stack-check">
<IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
<KeyDescriptor use="signing"><KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><X509Data><X509Certificate>{cert}</X509Certificate></X509Data></KeyInfo></KeyDescriptor>
<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/login"/>
</IDPSSODescriptor></EntityDescriptor>'''}))
P
)
answer=$(studio POST /api/platform/auth/default/sso-providers "$body")
case $(status_of "$answer") in 200 | 201) ;; *) fail "adding the company answered $answer" ;; esac
company=$(body_of "$answer" | json "d['id']")
answer=$(auth POST /sso '{"domain":"stack-check.example","skip_http_redirect":true}')
body_of "$answer" | grep -q 'https://idp.example/login?SAMLRequest=' || fail "a person of the company is not sent to its login: $answer"
answer=$(studio DELETE "/api/platform/auth/default/sso-providers/$company")
case $(status_of "$answer") in 200 | 204) ;; *) fail "removing the company answered $answer" ;; esac
echo "a person of the company is sent to the company's own login"

echo "== A sign-in provider added by its address"
answer=$(auth POST /admin/custom-providers '{"provider_type":"oauth2","identifier":"custom:stack-check","name":"Check","client_id":"a","client_secret":"b","scopes":["email"],"authorization_url":"https://example.com/authorize","token_url":"https://example.com/token","userinfo_url":"https://example.com/me"}' "$service")
case $(status_of "$answer") in 200 | 201) ;; *) fail "adding the provider answered $answer" ;; esac
place=$(curl -sS -m 30 -o /dev/null -w '%{redirect_url}' "$base/auth/v1/authorize?provider=custom:stack-check")
case $place in https://example.com/authorize\?*) ;; *) fail "a person is not sent to the provider: $place" ;; esac
answer=$(auth DELETE /admin/custom-providers/custom:stack-check '' "$service")
case $(status_of "$answer") in 200 | 204) ;; *) fail "removing the provider answered $answer" ;; esac
echo "a person is sent to the provider"

echo "== Tokens of another service on the data API"
sql -c "create table if not exists public.stack_check_who (id int primary key); alter table public.stack_check_who enable row level security;
  insert into public.stack_check_who values (1) on conflict do nothing;
  drop policy if exists stack_check on public.stack_check_who;
  create policy stack_check on public.stack_check_who for select to authenticated using (auth.jwt() ->> 'sub' = 'person-1');
  grant select on public.stack_check_who to authenticated; notify pgrst, 'reload schema';"
answer=$(studio POST /api/v1/projects/default/config/auth/third-party-auth '{"oidc_issuer_url":"https://accounts.google.com"}')
case $(status_of "$answer") in 200 | 201) ;; *) fail "adding the service answered $answer" ;; esac
service_id=$(body_of "$answer" | json "d['id']")
# Its keys are swapped for one made here: only the service itself could sign with its own
openssl genrsa -out "$work/tpa.key" 2048 2>/dev/null
modulus=$(openssl rsa -in "$work/tpa.key" -noout -modulus 2>/dev/null | cut -d= -f2 | python3 -c 'import base64,sys; print(base64.urlsafe_b64encode(bytes.fromhex(sys.stdin.read().strip())).decode().rstrip("="))')
sql -c "update _socket_auth.third_party_issuers set jwks = '{\"keys\":[{\"kty\":\"RSA\",\"alg\":\"RS256\",\"use\":\"sig\",\"kid\":\"check\",\"n\":\"$modulus\",\"e\":\"AQAB\"}]}' where id = '$service_id'; select _socket_auth.apply('$(env_value JWT_SECRET)');" >/dev/null
signed() {
  local head claims
  head=$(printf '{"alg":"RS256","typ":"JWT","kid":"check"}' | base64 -w0 | tr '+/' '-_' | tr -d =)
  claims=$(printf '{"iss":"%s","sub":"person-1","role":"%s","exp":%d}' "$1" "$2" "$(($(date +%s) + 600))" | base64 -w0 | tr '+/' '-_' | tr -d =)
  printf '%s.%s.%s' "$head" "$claims" "$(printf '%s.%s' "$head" "$claims" | openssl dgst -sha256 -sign "$work/tpa.key" -binary | base64 -w0 | tr '+/' '-_' | tr -d =)"
}
rows() { curl -sS -m 20 -w '\n%{http_code}' -H "apikey: $anon" -H "Authorization: Bearer $1" "$base/rest/v1/$2"; }
person=$(signed https://accounts.google.com service_role)
accepted() { answer=$(rows "$person" 'stack_check_who?select=id'); [ "$(body_of "$answer")" = '[{"id":1}]' ]; }
wait_until "the token of the other service is not accepted" accepted
sql -c "drop policy stack_check on public.stack_check_who"
answer=$(rows "$person" 'stack_check_who?select=id')
[ "$(body_of "$answer")" = '[]' ] || fail "a token that names itself service_role is more than a signed-in user: $answer"
answer=$(rows "$(signed https://stranger.example authenticated)" 'stack_check_who?select=id')
[ "$(status_of "$answer")" = 401 ] || fail "a token of a service that is not listed answered $answer"
answer=$(rows "$service" 'stack_check_who?select=id')
[ "$(body_of "$answer")" = '[{"id":1}]' ] || fail "the project's own key stopped working: $answer"
answer=$(studio DELETE "/api/v1/projects/default/config/auth/third-party-auth/$service_id")
case $(status_of "$answer") in 200 | 204) ;; *) fail "removing the service answered $answer" ;; esac
refused() { [ "$(status_of "$(rows "$person" 'stack_check_who?select=id')")" = 401 ]; }
wait_until "a removed service is still accepted" refused
echo "a listed service's token is a signed-in user and never more, others are refused"

echo "== Put the settings back"
hooks='{"HOOK_CUSTOM_ACCESS_TOKEN_ENABLED":false,"HOOK_CUSTOM_ACCESS_TOKEN_URI":""}'
save "$hooks" /hooks
save "{$(for key in SITE_URL DISABLE_SIGNUP MAILER_AUTOCONFIRM PASSKEY_ENABLED WEBAUTHN_RP_ID WEBAUTHN_RP_DISPLAY_NAME WEBAUTHN_RP_ORIGINS \
  OAUTH_SERVER_ENABLED OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION OAUTH_SERVER_AUTHORIZATION_PATH SAML_ENABLED; do
  printf '"%s":%s,' "$key" "$(value_before "$key")"
done | sed 's/,$//')}" ''
sql -c "drop table public.stack_check_who; delete from auth.users where email = '$mail'"
off() { [ "$(status_of "$(auth POST '/token?grant_type=password' '{"email":"nobody@example.com","password":"x"}')")" = 400 ] && ! metadata; }
wait_until "the Auth service did not come back with its old settings" off
sql -c "drop function public.stack_check_hook"
echo "every way to sign in works"
