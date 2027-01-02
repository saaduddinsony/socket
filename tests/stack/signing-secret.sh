#!/usr/bin/env bash
# Replaces the signing secret of the first project and of one of its own, step by step, while a
# person is signed in and apps use every kind of key. After each step every service is asked
# directly, not only at the gateway: with the old keys, the new ones and forged ones.
#
#   tests/stack/signing-secret.sh    in the folder with docker-compose.yml and .env
#   tests/stack/signing-secret.sh <id> <ref> [joined]    only this project, which is on a joined server
#
# It adds a project and leaves the first one with another secret than .env has. For a throwaway
# install only. NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
prefix=${SOCKET_CONTAINER_PREFIX:-default}
jar=$(mktemp)
work=$(mktemp -d)
trap 'rm -rf "$jar" "$work"' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
studio() { # method, path, optional JSON. Prints the body, then the status on the last line.
  curl -sS -m 250 -b "$jar" -c "$jar" -X "$1" -w '\n%{http_code}' \
    ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"
}
ok() { # method, path, optional JSON. Prints the body.
  local answer
  answer=$(studio "$@")
  case $(status_of "$answer") in 200 | 201 | 202) body_of "$answer" ;; *) fail "$1 $2 answered $(status_of "$answer"): $(body_of "$answer" | head -c 400)" ;; esac
}
sign_in() {
  ok POST /api/self-hosted/sign-in "$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
    "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")" >/dev/null
}
# A token signed here: secret, role, name of the key or nothing
token() {
  python3 - "$@" <<'PY'
import base64, hashlib, hmac, json, sys, time
secret, role, kid = sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else ''
b64 = lambda data: base64.urlsafe_b64encode(data).decode().rstrip('=')
head = {'alg': 'HS256', 'typ': 'JWT', **({'kid': kid} if kid else {})}
text = '.'.join(b64(json.dumps(part).encode()) for part in (head, {'role': role, 'iss': 'supabase', 'iat': int(time.time()), 'exp': int(time.time()) + 3600}))
print(text + '.' + b64(hmac.new(secret.encode(), text.encode(), hashlib.sha256).digest()))
PY
}

services_say() { # taken or refused, what it is, a service token: asks each service itself
  local wanted=$1 what=$2 answer
  answer=$(docker exec -i "$prefix-studio" node - "$ref" "$wanted" "$3" "$joined" <<'JS'
const http = require('node:http')
const [ref, wanted, token, joined] = process.argv.slice(2)
const host = (role) => (ref === 'default' ? role : `socket-${ref}-${role}`)
const tenant = `${ref === 'default' ? 'realtime-dev' : ref}.supabase-realtime`
const ask = (url, more = {}, body) =>
  new Promise((done) => {
    const request = http.request(url, {
      method: body ? 'POST' : 'GET',
      timeout: 5000,
      headers: { apikey: token, Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}), ...more },
    }, (response) => { response.resume(); done(response.statusCode) })
    request.on('error', () => done(0))
    request.on('timeout', () => request.destroy())
    request.end(body)
  })
const services = {
  auth: () => ask(`http://${host('auth')}:9999/admin/users?per_page=1`),
  rest: () => ask(`http://${host('rest')}:3000/`),
  storage: () => ask(`http://${host('storage')}:5000/bucket`),
  realtime: () => ask('http://realtime-dev.supabase-realtime:4000/api/broadcast', { Host: tenant }, '{"messages":[]}'),
}
// A project on a joined server has no Realtime
if (joined) delete services.realtime
const right = (name, status) => {
  if (!status || status >= 500) return false
  const refused = [401, 403].includes(status) || (name === 'storage' && status === 400)
  return wanted === 'refused' ? refused : !refused
}
void (async () => {
  let wrong
  for (let attempt = 0; attempt < 20; attempt++) {
    const answers = await Promise.all(Object.entries(services).map(async ([name, run]) => [name, await run()]))
    wrong = answers.filter(([name, status]) => !right(name, status))
    if (!wrong.length) break
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  console.log(wrong.map((pair) => pair.join(' ')).join(', ') || 'right')
})()
JS
  )
  [ "$answer" = right ] || fail "$what should be $wanted, but: $answer"
}

at() { # key, path, more for curl: the status the gateway answers
  local key=$1 path=$2
  shift 2
  curl -sS -m 60 -o "$work/answer" -w '%{http_code}' -H "apikey: $key" -H "Authorization: Bearer $key" "$@" "$api$path" || true
}
gateway_says() { # status, what it is, key: the Data API, Auth, Storage and the functions
  local wanted=$1 what=$2 key=$3 path code attempt
  for path in '/rest/v1/signing_check?select=id' '/auth/v1/user-or-not' /storage/v1/bucket /functions/v1/signing-check; do
    [ -n "$joined" ] && [[ $path == /functions/* ]] && continue
    for attempt in $(seq 20); do
      code=$(at "$key" "$path")
      # Auth has no such page, which only a key that is let in is told
      [ "$path" = /auth/v1/user-or-not ] && [ "$code" = 404 ] && code=200
      # The gateway leaves keys to Storage, which says no in its own way
      [ "$path" = /storage/v1/bucket ] && [ "$code" = 400 ] && grep -q '"403"' "$work/answer" && code=401
      [ "$code" = "$wanted" ] && break
      [ "$attempt" -lt 20 ] || fail "$what: $path answered $code instead of $wanted: $(head -c 300 "$work/answer")"
      sleep 2
    done
  done
}
link_says() { # status pattern, what it is, link
  local code
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$api/storage/v1$3")
  [[ $code == $1 ]] || fail "$2 answered $code, expected $1"
}
make_link() {
  curl -sS -H "apikey: $1" -H "Authorization: Bearer $1" -H 'Content-Type: application/json' \
    -d '{"expiresIn":36000}' "$api/storage/v1/object/sign/signing-check/file.txt" | json "d['signedURL']"
}
session() { # grant type, JSON: writes access and refresh, the tokens of the person
  curl -sS -m 30 -H "apikey: $sb_key" -H 'Content-Type: application/json' -d "$2" "$api/auth/v1/token?grant_type=$1" >"$work/session"
  access=$(json "d.get('access_token')" <"$work/session")
  refresh=$(json "d.get('refresh_token')" <"$work/session")
  [ "$access" != None ] || fail "no session by $1: $(cat "$work/session")"
}
person_says() { # taken or refused, access token
  local code
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $sb_key" -H "Authorization: Bearer $2" "$api/auth/v1/user")
  [ "$1:$code" = taken:200 ] || [[ "$1:$code" == refused:40[13] ]] || fail "the person's token should be $1, Auth answered $code"
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $sb_key" -H "Authorization: Bearer $2" "$api/rest/v1/signing_check?select=id")
  [ "$1:$code" = taken:200 ] || [ "$1:$code" = refused:401 ] || fail "the person's token should be $1, the Data API answered $code"
}
name_in() { cut -d. -f1 <<<"$1" | python3 -c "import base64,json,sys; h=sys.stdin.read().strip(); print(json.loads(base64.urlsafe_b64decode(h + '=' * (-len(h) % 4))).get('kid', 'none'))"; }

alg_in() { cut -d. -f1 <<<"$1" | python3 -c "import base64,json,sys; h=sys.stdin.read().strip(); print(json.loads(base64.urlsafe_b64decode(h + '=' * (-len(h) % 4))).get('alg', 'none'))"; }

pair_do() { # action: runs a sign-in-token step and waits for it, without checking the step
  local view
  ok POST "$keys/$public/signing-keys" "{\"action\":\"$1\"}" >/dev/null
  for _ in $(seq 150); do
    view=$(ok GET "$keys/$public/signing-keys")
    [ "$(json "d['busy']" <<<"$view")" = None ] && break
    sleep 2
  done
  [ "$(json "(d['busy'], d['error'])" <<<"$view")" = "(None, None)" ] || fail "after \"$1\" the keys are: $view"
  printf '%s' "$view"
}

sign_in_tokens() { # runs on the default project, after its secret flow
  public=default ref=default api=$base db="$prefix-db"
  sb_key=$(ok POST "/api/v1/projects/default/api-keys" "{\"type\":\"secret\",\"name\":\"idtoken_$RANDOM\"}" | json "d['api_key']")
  curl -sS -o /dev/null -H "apikey: $sb_key" -H "Authorization: Bearer $sb_key" -H 'Content-Type: application/json' "$api/auth/v1/admin/users" \
    -d '{"email":"idtoken@stack-check.test","password":"a-long-password-1","email_confirm":true}' || true
  local view pair_kid

  step "default: sign-in tokens are off, so the secret signs the tokens of people"
  session password '{"email":"idtoken@stack-check.test","password":"a-long-password-1"}'
  [ "$(alg_in "$access")" = HS256 ] || fail "with no pair the token is $(alg_in "$access"), not HS256"
  person_says taken "$access"

  step "default: turn sign-in tokens on, and the pair signs the tokens of people"
  view=$(pair_do pair)
  pair_kid=$(json "d['signIns']['pair']['id']" <<<"$view")
  [[ "$pair_kid" == socket-* ]] || fail "no pair signs after turning sign-in tokens on: $view"
  session password '{"email":"idtoken@stack-check.test","password":"a-long-password-1"}'
  [ "$(alg_in "$access")" = ES256 ] || fail "with a pair the token is $(alg_in "$access"), not ES256"
  [ "$(name_in "$access")" = "$pair_kid" ] || fail "the token is signed by $(name_in "$access"), not the pair $pair_kid"
  person_says taken "$access"
  gateway_says 200 "the dashboard secret key, still working while the pair signs" "$sb_key"
  es256_access=$access

  step "default: the public key is served, and only the public part"
  curl -sS "$api/auth/v1/.well-known/jwks.json" >"$work/jwks"
  export JWKS_KID=$pair_kid
  [ "$(json "any(k.get('kid')==os.environ['JWKS_KID'] and k.get('kty')=='EC' and 'd' not in k for k in d['keys'])" <"$work/jwks")" = True ] ||
    fail "the public key $pair_kid is not served at jwks.json: $(cat "$work/jwks")"

  step "default: turn sign-in tokens off; the secret signs again, the pair is still accepted"
  pair_do pair_stop >/dev/null
  session password '{"email":"idtoken@stack-check.test","password":"a-long-password-1"}'
  [ "$(alg_in "$access")" = HS256 ] || fail "after off the token is $(alg_in "$access"), not HS256"
  person_says taken "$es256_access"

  step "default: end the earlier pair; its tokens are refused at once"
  pair_do pair_end >/dev/null
  person_says refused "$es256_access"
  echo "sign-in tokens turn on and off, Auth and the Data API check the pair, the dashboard secret key keeps working, and ending the pair is at once"
}

ok_or_nothing() { sign_in 2>/dev/null; body_of "$(studio GET "$1")"; }

keys=/api/platform/projects
take() { # step, state after it, "twice" for a second press while the first is under way
  local view
  ok POST "$keys/$public/signing-keys" "{\"action\":\"$1\"}" >/dev/null
  if [ "${3:-}" = twice ]; then
    view=$(studio POST "$keys/$public/signing-keys" "{\"action\":\"$1\"}")
    [ "$(status_of "$view")" = 409 ] || fail "a second press of \"$1\" answered $(status_of "$view"), not 409"
  fi
  for _ in $(seq 150); do
    view=$(ok GET "$keys/$public/signing-keys")
    [ "$(json "d['busy']" <<<"$view")" = None ] && break
    sleep 2
  done
  [ "$(json "(d['busy'], d['error'], d['step'])" <<<"$view")" = "(None, None, '$2')" ] && return 0
  if [[ $view == *Realtime* ]]; then # when it started, who changed its settings, and what it refused
    docker inspect -f 'Realtime started at {{.State.StartedAt}}, restarts {{.RestartCount}}' "$prefix-realtime" >&2 || true
    docker logs --since 4m "$prefix-realtime" 2>&1 | grep -E 'Access RealtimeWeb|PUT |Sent 40|Disconnecting|JWT|error' |
      sed -E 's/eyJ[A-Za-z0-9_.-]+/[key]/g' | cut -c1-240 | tail -n 60 >&2 || true
    docker exec "$prefix-db" psql -X -U supabase_admin -d postgres -Atc \
      "select external_id, updated_at, jsonb_array_length(coalesce(jwt_jwks->'keys', '[]')) from _realtime.tenants" >&2 || true
  fi
  fail "after \"$1\" the keys are: $view"
}
sees() { # what the function and SQL that signs tokens work with: the key and secret in use
  local wanted_key=$1 wanted_secret=$2 got attempt
  for attempt in $(seq 20); do
    [ -z "$joined" ] || break
    at "$sb_key" /functions/v1/signing-check >/dev/null
    got=$(cat "$work/answer")
    [ "$got" = "$(printf %s "$wanted_key" | sha256sum | cut -d' ' -f1)" ] && break
    [ "$attempt" -lt 20 ] || fail "the function works with another service key: $got"
    sleep 2
  done
  at "$sb_key" /rest/v1/rpc/signing_secret_in_sql >/dev/null
  [ "$(json d <"$work/answer")" = "$(printf %s "$wanted_secret" | sha256sum | cut -d' ' -f1)" ] || fail "SQL reads another secret than the one in use: $(cat "$work/answer")"
  got=$(docker exec "$db" psql -U postgres -d postgres -qtAc 'select public.signing_secret_in_sql()')
  [ "$got" = "$(printf %s "$wanted_secret" | sha256sum | cut -d' ' -f1)" ] || fail "a scheduled job would read another secret than the one in use"
}

replace_secret() { # name in addresses, name of containers
  public=$1 ref=$2
  if [ "$ref" = default ]; then api=$base db="$prefix-db"; else api=$base/projects/$public db="socket-$ref-db"; fi

  step "$public: a table, a person, a file, a function and every kind of key"
  local backup part view links_have_key connection old old_anon old_secret new new_anon new_secret new_name forged link_before link_after first_access
  connection=$(ok GET "$keys/$public/connection")
  old=$(json "d['service_role_key']" <<<"$connection")
  old_anon=$(json "d['anon_key']" <<<"$connection")
  old_secret=$(ok GET "$keys/$public/signing-keys/newest" | json "d['secret']")
  docker exec -i "$db" psql -v ON_ERROR_STOP=1 -qU postgres -d postgres <<'SQL'
create table if not exists public.signing_check (id int primary key);
insert into public.signing_check values (1) on conflict do nothing;
grant select on public.signing_check to anon, authenticated, service_role;
create or replace function public.signing_secret_in_sql() returns text language sql stable
  as $$ select encode(sha256(convert_to(current_setting('app.settings.jwt_secret', true), 'utf8')), 'hex') $$;
notify pgrst, 'reload schema';
SQL
  # As older versions left it for SQL that signs tokens in a scheduled job
  docker exec "$db" psql -v ON_ERROR_STOP=1 -qU supabase_admin -d postgres -c "alter database postgres set \"app.settings.jwt_secret\" to '$old_secret'"
  sb_key=$(ok POST "/api/v1/projects/$public/api-keys" "{\"type\":\"secret\",\"name\":\"signing_check_$RANDOM\"}" | json "d['api_key']")
  curl -sS -o /dev/null -X PUT -H "apikey: $old" -H 'Content-Type: application/json' "$api/socket/v1/admin/functions/signing-check" -d "$(python3 - <<'PY'
import json
print(json.dumps({'files': {'index.ts': """Deno.serve(async () => {
  const key = new TextEncoder().encode(Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', key))
  return new Response([...hash].map((byte) => byte.toString(16).padStart(2, '0')).join(''))
})"""}}))
PY
  )"
  gateway_says 200 "the secret key made in the dashboard" "$sb_key"
  gateway_says 200 "the service key" "$old"
  curl -sS -o /dev/null -H "apikey: $old" -H "Authorization: Bearer $old" -H 'Content-Type: application/json' "$api/storage/v1/bucket" -d '{"id":"signing-check","name":"signing-check","public":false}'
  curl -sS -o /dev/null -H "apikey: $old" -H "Authorization: Bearer $old" -H 'x-upsert: true' -H 'Content-Type: text/plain' "$api/storage/v1/object/signing-check/file.txt" -d 'a file'
  links_have_key=$(ok GET "$keys/$public/signing-keys" | json "bool(d['linksSafeSince'])")
  link_before=$(make_link "$old")
  link_says 200 "the link from before" "$link_before"
  curl -sS -o /dev/null -H "apikey: $old" -H "Authorization: Bearer $old" -H 'Content-Type: application/json' "$api/auth/v1/admin/users" \
    -d '{"email":"signed-in@stack-check.test","password":"a-long-password-1","email_confirm":true}'
  session password '{"email":"signed-in@stack-check.test","password":"a-long-password-1"}'
  first_access=$access
  person_says taken "$first_access"
  sees "$old" "$old_secret"
  services_say taken "the first service key" "$old"
  services_say refused "a token of nobody" "$(token "$(head -c 32 /dev/urandom | base64 | tr -d '/+=\n')" service_role)"
  if [ "$ref" = default ]; then
    ok POST /api/platform/database/default/backups '{}' >/dev/null
    for _ in $(seq 90); do
      backup=$(ok GET /api/platform/database/default/backups | json "'' if d['socket']['running'] else sorted(b['name'] for b in d['socket']['backups'])[-1]")
      [ -n "$backup" ] && break
      sleep 2
    done
    for part in "$backup" "${backup%.dump}.files" "${backup%.dump}.json"; do docker cp "$prefix-studio:/app/backups/$part" "$work/" >/dev/null; done
  fi
  view=$(ok GET "$keys/$public/signing-keys")
  [ "$(json "d['available'] and d['step'] in ('first', 'settled') and not d['busy']" <<<"$view")" = True ] || fail "the page starts with $view"
  echo "all of it works"

  step "$public: step 1, the new keys work next to the old ones"
  take prepare prepared
  new=$(ok GET "$keys/$public/signing-keys/newest")
  new_anon=$(json "d['anonKey']" <<<"$new") new_secret=$(json "d['secret']" <<<"$new") new=$(json "d['serviceKey']" <<<"$new")
  new_name=$(name_in "$new")
  [ "$new" != "$old" ] && [ "$new_name" != none ] || fail "no new keys were made"
  forged=$(token "a-made-up-secret-0123456789-0123456789" service_role "$new_name")
  both() {
    services_say taken "the old service key" "$old"
    services_say taken "the new service key" "$new"
    services_say refused "a forged token with the name of the new key" "$forged"
    gateway_says 200 "the old service key" "$old"
    gateway_says 200 "the new service key" "$new"
    gateway_says 200 "the secret key made in the dashboard" "$sb_key"
    [ "$(at "$old_anon" '/rest/v1/signing_check?select=id')" = 200 ] || fail "the old anon key is refused"
    [ "$(at "$new_anon" '/rest/v1/signing_check?select=id')" = 200 ] || fail "the new anon key is refused"
    link_says 200 "the link from before" "$link_before"
    person_says taken "$first_access"
  }
  both
  sees "$old" "$old_secret"
  session refresh_token "{\"refresh_token\":\"$refresh\"}"
  [ "$(name_in "$access")" != "$new_name" ] || fail "the new secret signs before step 2"
  link_after=$(make_link "$old")
  echo "both work everywhere, the old secret signs"

  step "$public: step 2, the new secret signs, and a second press changes nothing"
  take switch switched twice
  both
  sees "$new" "$new_secret"
  session refresh_token "{\"refresh_token\":\"$refresh\"}"
  [ "$(name_in "$access")" = "$new_name" ] || fail "a renewed session is signed with $(name_in "$access")"
  person_says taken "$access"
  [ "$(ok GET "$keys/$public/connection" | json "d['service_role_key']")" = "$new" ] || fail "the dashboard still shows the old service key"
  for attempt in $(seq 40); do
    [ "$(ok GET "$keys/$public/signing-keys" | json "bool(d['oldKeyUse']['anon'] and d['oldKeyUse']['service'] and d['oldKeyUse']['user'])")" = True ] && break
    [ "$attempt" -lt 40 ] || fail "the use of the old keys was not noticed: $(ok GET "$keys/$public/signing-keys")"
    sleep 3
  done
  echo "both still work, a renewed session is of the new kind, and the page says who uses the old keys"

  if [ "$ref" = default ]; then
    step "$public: a redeploy with the .env of before changes nothing"
    docker compose up -d --force-recreate --no-deps keys-init rest auth storage realtime functions kong studio >"$work/up.log" 2>&1 || fail "the redeploy failed: $(tail -n 5 "$work/up.log")"
    for attempt in $(seq 60); do
      studio GET /api/get-utc-time 2>/dev/null | tail -n 1 | grep -qx 200 && break
      [ "$attempt" -lt 60 ] || fail "the dashboard did not come back"
      sleep 3
    done
    ok GET "$keys/$public/signing-keys" >/dev/null # still signed in to the dashboard
    # Realtime writes the first project's settings again when it starts
    sleep 65
    both
    sees "$new" "$new_secret"
    echo "both keys still work, the new secret signs"
  fi

  step "$public: back to step 1 and forward again"
  take undo prepared
  both
  sees "$old" "$old_secret"
  take switch switched
  both

  step "$public: step 3, the old keys end"
  take retire settled
  ended() {
    services_say refused "the old service key" "$old"
    services_say refused "a fresh token of the old secret" "$(token "$old_secret" service_role)"
    services_say refused "a forged token with the name of the new key" "$forged"
    services_say taken "the new service key" "$new"
    gateway_says 401 "the old service key" "$old"
    gateway_says 200 "the new service key" "$new"
    gateway_says 200 "the secret key made in the dashboard" "$sb_key"
    [ "$(at "$old_anon" '/rest/v1/signing_check?select=id')" = 401 ] || fail "the old anon key still works"
    person_says refused "$first_access"
    person_says taken "$access"
    [ "${1:-}" = restored ] || link_says 200 "the link made after step 1" "$link_after"
    sees "$new" "$new_secret"
  }
  ended
  [ "$links_have_key" = True ] || link_says '4*' "the link from before step 1" "$link_before"
  session refresh_token "{\"refresh_token\":\"$refresh\"}"
  session password '{"email":"signed-in@stack-check.test","password":"a-long-password-1"}'
  if [ "$ref" = default ]; then
    docker compose up -d --force-recreate --no-deps keys-init rest auth storage realtime functions kong >"$work/up.log" 2>&1 || fail "the redeploy failed: $(tail -n 5 "$work/up.log")"
    sleep 65
    ended
    echo "a redeploy does not bring the old keys back"
    # A login that was changed since the backup must still open the dashboard after it
    ok PATCH /api/platform/profile '{"first_name":"Stack","last_name":"Check"}' >/dev/null
    ./restore-backup.sh "$work/$backup" --yes >"$work/restore" 2>&1 || fail "the restore failed: $(tail -n 5 "$work/restore")"
    # Up to a minute for the records of Socket, and one more for what Realtime reads from them
    for attempt in $(seq 60); do
      [ "$(ok_or_nothing "$keys/default/signing-keys" | json "d['step']" 2>/dev/null)" = settled ] && break
      [ "$attempt" -lt 60 ] || fail "nobody gets into the dashboard after the restore, or it shows other keys: $(studio GET "$keys/default/signing-keys")"
      sleep 3
    done
    sleep 65
    # The session of now is not in the backup, the person is
    session password '{"email":"signed-in@stack-check.test","password":"a-long-password-1"}'
    ended restored
    # The key for links came after the backup, so links are signed with the new secret again
    link_after=$(make_link "$new")
    link_says 200 "a link made after the restore" "$link_after"
    echo "nor does a restore of a backup from before"
  fi
  echo "every service refuses the old ones; the person, the file and the function are as before"

  step "$public: a forgotten app gets its keys back, and they end again"
  take undo switched
  both_after_undo() {
    services_say taken "the old service key" "$old"
    services_say taken "the new service key" "$new"
    gateway_says 200 "the old service key" "$old"
  }
  both_after_undo
  take retire settled
  ended

  step "$public: a secret that got out is replaced at once"
  local before=$new
  take replace settled
  new=$(ok GET "$keys/$public/signing-keys/newest" | json "d['serviceKey']")
  [ "$new" != "$before" ] || fail "nothing was replaced"
  services_say refused "the service key from before" "$before"
  services_say refused "the first service key" "$old"
  services_say taken "the new service key" "$new"
  gateway_says 401 "the service key from before" "$before"
  gateway_says 200 "the new service key" "$new"
  gateway_says 200 "the secret key made in the dashboard" "$sb_key"
  echo "the key from before is refused everywhere, the new one works"
}

joined=${3:-}
sign_in
if [ -n "${1:-}" ]; then
  replace_secret "$1" "$2"
  exit
fi

step "Create a project with Realtime and functions"
made=$(ok POST "$keys" '{"name":"Signing secret","organization_slug":"default-org-slug"}')
own=$(json "d['ref']" <<<"$made")
internal=$(json "d.get('internal_ref') or d['ref']" <<<"$made")
for attempt in $(seq 80); do
  [ "$(body_of "$(studio GET "$keys/$own/status")" | json "d.get('status')" 2>/dev/null)" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 80 ] || fail "the project is not ready"
  sleep 4
done
ok PATCH "$keys/$own/services" '{"services":{"realtime":true,"functions":true}}' >/dev/null
for attempt in $(seq 60); do
  sleep 3
  [ "$(ok GET "$keys/$own/services" | json "(d.get('job') or {}).get('state')")" = running ] || break
done
echo "made $own"

replace_secret "$own" "$internal"
replace_secret default default

sign_in_tokens

step "The other project does not take the keys of the first one"
new=$(ok GET "$keys/default/signing-keys/newest" | json "d['serviceKey']")
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $new" -H "Authorization: Bearer $new" "$base/projects/$own/rest/v1/signing_check")
[ "$code" = 403 ] || [ "$code" = 401 ] || fail "a key of the first project opens the other one: $code"
ok DELETE "$keys/$own" >/dev/null
printf '\nThe signing secrets were replaced, and nobody was locked out by accident.\n'
