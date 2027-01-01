#!/usr/bin/env bash
# A login for each person: invites people with each role, tries what each one may and may not
# do, two-step sign-in, the reset script, and that rows written into the database by hand give
# nobody anything.
#
#   tests/stack/team.sh          in the folder with docker-compose.yml and .env, on a stack
#                                that has at least one project of its own or room for one
#
# It adds logins and a project, for a throwaway install only. NEVER run it on a server that
# holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }
body_of() { sed '$d' <<<"$1"; }
status_of() { tail -n 1 <<<"$1"; }
as() { # person, method, path, optional JSON. Prints the body, then the status on the last line.
  curl -sS -m 60 -b "$work/$1" -c "$work/$1" -X "$2" -w '\n%{http_code}' \
    ${4:+-H 'Content-Type: application/json' -d "$4"} "$base$3"
}
expect() { # status, person, method, path, optional JSON
  local answer
  answer=$(as "$2" "$3" "$4" "${5:-}")
  [[ " $1 " == *" $(status_of "$answer") "* ]] ||
    fail "$3 $4 answered $(status_of "$answer") for $2, expected $1: $(body_of "$answer" | head -c 300)"
}
login_body() { python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' "$1" "$2"; }
sql() { docker exec -i default-db psql -X -U supabase_admin -d postgres -qtA -v ON_ERROR_STOP=1 -c "$1"; }
totp() { # secret, steps from now
  python3 -c '
import base64, hashlib, hmac, struct, sys, time
key = base64.b32decode(sys.argv[1] + "=" * (-len(sys.argv[1]) % 8))
mac = hmac.new(key, struct.pack(">Q", int(time.time()) // 30 + int(sys.argv[2])), hashlib.sha1).digest()
at = mac[-1] & 15
print("%06d" % ((struct.unpack(">I", mac[at:at + 4])[0] & 0x7FFFFFFF) % 1000000))' "$1" "${2:-0}"
}
mark=$RANDOM$RANDOM

step "The login from .env still opens the dashboard, as an owner"
expect 200 server POST /api/self-hosted/sign-in "$(login_body "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")"
me=$(body_of "$(as server GET /api/self-hosted/me)")
[ "$(json "(d['is_server_login'], d['organizations'][0]['role_id'])" <<<"$me")" = "(True, 1)" ] || fail "the server login is $me"
ref=$(body_of "$(as server POST /api/platform/projects "{\"name\":\"Team $mark\",\"organization_slug\":\"default-org-slug\"}")" | json "d['ref']")
for attempt in $(seq 60); do
  [ "$(body_of "$(as server GET "/api/platform/projects/$ref/status")" | json "d.get('status')")" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 60 ] || fail "the project was not ready after 5 minutes"
  sleep 5
done
key=$(body_of "$(as server GET "/api/platform/projects/$ref/connection")" | json "d['service_role_key']")

step "Invite one person for each role"
members=/api/platform/organizations/default-org-slug/members
invite() { # person, role
  local made token
  made=$(as server POST "$members/invitations" "{\"email\":\"$1-$mark@example.com\",\"role_id\":$2}")
  [ "$(status_of "$made")" = 201 ] || fail "inviting $1 answered $made"
  token=$(body_of "$made" | json "d['token']")
  [ -z "$(sql "select 1 from _socket_metadata.organization_invitations where to_jsonb(organization_invitations)::text like '%$token%'")" ] ||
    fail "the link of an invitation can be read in the database"
  expect 400 "$1" POST "$members/invitations/$token" '{"password":"short"}'
  expect 200 "$1" POST "$members/invitations/$token" "{\"password\":\"a-long-password-of-$1\",\"first_name\":\"$1\"}"
  expect 410 "nobody" POST "$members/invitations/$token" '{"password":"a-second-use-of-it"}'
  expect 200 "$1" GET /api/self-hosted/me
}
invite owner 1; invite admin 2; invite developer 3; invite reader 4
expect 401 stranger GET /api/self-hosted/me
echo "four people joined, a link works once"

step "What each one may do"
query='{"query":"select 1 as one"}'
expect "200 201" owner POST "/api/platform/pg-meta/$ref/query" "$query"
expect "200 201" admin POST "/api/platform/pg-meta/$ref/query" "$query"
expect "200 201" developer POST "/api/platform/pg-meta/$ref/query" "$query"
expect 403 reader POST "/api/platform/pg-meta/$ref/query" "$query"
expect 403 reader POST "/api/platform/projects/$ref/notebooks/run" '{"sql":"select 1"}'
expect 200 reader GET "/api/platform/projects/$ref"
expect 403 reader GET "/api/platform/projects/$ref/connection"
expect 403 reader GET "/api/v1/projects/$ref/api-keys?reveal=true"
expect 403 reader GET "/api/platform/auth/$ref/users"
expect 403 reader GET "/api/platform/projects/$ref/logs"
expect 403 reader DELETE "/api/platform/projects/$ref"
expect 403 developer DELETE "/api/platform/projects/$ref"
expect 403 developer POST "$members/invitations" "{\"email\":\"x-$mark@example.com\",\"role_id\":4}"
expect 403 developer GET "/api/platform/database/$ref/backups/downloadable-backups"
expect 403 admin POST "$members/invitations" "{\"email\":\"y-$mark@example.com\",\"role_id\":1}"
for person in admin developer reader; do
  # An access token opens every project, an update replaces the server
  expect 403 "$person" POST /api/platform/profile/access-tokens '{"name":"x","access":"write"}'
  expect 403 "$person" POST /api/self-hosted/updates '{"version":"99.0.0"}'
done
for page in "/api/platform/projects/$ref" /api/platform/projects "/api/platform/organizations/default-org-slug/projects" \
  "/api/platform/projects/$ref/settings" "/api/platform/projects/$ref/services" "/api/platform/props/project/$ref"; do
  answer=$(as reader GET "$page")
  ! grep -qF "$key" <<<"$answer" || fail "$page shows the secret key to a read-only person"
  ! grep -qF "$(env_value SERVICE_ROLE_KEY)" <<<"$answer" || fail "$page shows the first project's secret key to a read-only person"
done
hook="create table public.role_$mark (id int); create trigger role_$mark after insert on public.role_$mark for each row execute function supabase_functions.http_request('https://example.com/$mark', 'POST', '{\\\"Authorization\\\":\\\"Bearer hook-$mark\\\"}', '{}', '1000')"
expect "200 201" developer POST "/api/platform/pg-meta/$ref/query" "{\"query\":\"$hook\"}"
shows() { # person, address, text
  local answer
  answer=$(as "$1" GET "$2")
  grep -q "$3" <<<"$answer"
}
shows developer "/api/platform/pg-meta/$ref/triggers" "hook-$mark" || fail "a developer does not see the headers of a webhook"
shows reader "/api/platform/pg-meta/$ref/triggers" "role_$mark" || fail "a read-only person does not see a webhook"
! shows reader "/api/platform/pg-meta/$ref/triggers" "hook-$mark\\|example.com/$mark" || fail "a webhook shows its headers to a read-only person"
expect "200 201" developer POST "/api/platform/pg-meta/$ref/query" "{\"query\":\"drop table public.role_$mark\"}"
as developer POST "/api/platform/pg-meta/$ref/query" "{\"query\":\"select pg_sleep(8), 'live-$mark'\"}" >/dev/null &
running=$!
sleep 2
shows developer "/api/platform/database/$ref/observability-stats?section=connections" "live-$mark" || fail "a developer does not see a running query"
! shows reader "/api/platform/database/$ref/observability-stats?section=connections" "live-$mark" || fail "a running query shows its text to a read-only person"
wait "$running"
expect 200 reader GET "/api/platform/projects/$ref/logs/chart"
expect 403 reader GET "/api/platform/projects/$ref/logs/chart?search=a"
expect 200 developer GET "/api/platform/projects/$ref/logs/chart?search=a"
# On the first project a developer reads along like a read-only person
expect "200 201" server POST /api/platform/pg-meta/default/query "{\"query\":\"$hook\"}"
default_query=$(body_of "$(as server PUT /api/platform/projects/default/content "{\"id\":\"22222222-2222-4222-8222-222222222222\",\"name\":\"First $mark\",\"type\":\"sql\",\"visibility\":\"user\",\"content\":{\"sql\":\"select 'first-$mark'\",\"content_id\":\"22222222-2222-4222-8222-222222222222\",\"schema_version\":\"1.0\"}}")" | json "d['id']")
as server POST /api/platform/pg-meta/default/query "{\"query\":\"select pg_sleep(12), 'live-first-$mark'\"}" >/dev/null &
running=$!
sleep 2
for person in server admin; do
  shows "$person" /api/platform/pg-meta/default/triggers "Bearer hook-$mark" || fail "$person does not see the headers of a webhook of the first project"
  shows "$person" "/api/platform/database/default/observability-stats?section=connections" "live-first-$mark" || fail "$person does not see a running query of the first project"
  expect 200 "$person" GET "/api/platform/projects/default/content/item/$default_query"
done
for person in developer reader; do
  shows "$person" /api/platform/pg-meta/default/triggers "role_$mark" || fail "$person does not see a webhook of the first project"
  ! shows "$person" /api/platform/pg-meta/default/triggers "hook-$mark\|example.com/$mark" || fail "a webhook of the first project shows its headers to $person"
  shows "$person" "/api/platform/database/default/observability-stats?section=connections" '"pid"' || fail "$person does not see the sessions of the first project"
  ! shows "$person" "/api/platform/database/default/observability-stats?section=connections" "live-first-$mark" || fail "a running query of the first project shows its text to $person"
  expect 403 "$person" GET "/api/platform/projects/default/logs/chart?search=a"
  expect 403 "$person" GET "/api/platform/projects/default/content/item/$default_query"
  shows "$person" "/api/platform/projects/default/content?type=sql" "First $mark" || fail "$person does not see the name of a query of the first project"
  ! shows "$person" "/api/platform/projects/default/content?type=sql" "first-$mark" || fail "a list of the first project shows the SQL to $person"
done
wait "$running"
# An administrator opens a webhook and saves it, the way the dashboard does: from what it was sent
saved=$(body_of "$(as admin GET "/api/platform/pg-meta/default/triggers")" | NAME="role_$mark" json "json.dumps({'query': 'create or replace trigger ' + os.environ['NAME'] + ' after insert on public.' + os.environ['NAME'] + ' for each row execute function supabase_functions.http_request(' + ', '.join(chr(39) + a + chr(39) for a in next(t for t in d if t['name'] == os.environ['NAME'])['function_args']) + ')'})")
expect "200 201" admin POST /api/platform/pg-meta/default/query "$saved"
[ "$(sql "select encode(tgargs, 'escape') like '%Bearer hook-$mark%' from pg_trigger where tgname = 'role_$mark'")" = t ] || fail "a webhook that an administrator saved lost its headers"
expect "200 201" server POST /api/platform/pg-meta/default/query "{\"query\":\"drop table public.role_$mark\"}"
expect 200 server DELETE "/api/platform/projects/default/content?ids=$default_query"
echo "each role does its part and no more; a read-only person sees no key"

step "A person of another organization sees nothing of this one"
other=$(body_of "$(as server POST /api/platform/organizations "{\"name\":\"Other $mark\"}")" | json "d['slug']")
made=$(as server POST "/api/platform/organizations/$other/members/invitations" "{\"email\":\"other-$mark@example.com\",\"role_id\":1}")
token=$(body_of "$made" | json "d['token']")
expect 200 other POST "/api/platform/organizations/$other/members/invitations/$token" '{"password":"a-long-password-of-other"}'
expect "403 404" other GET "/api/platform/projects/$ref"
expect "403 404" other POST "/api/platform/pg-meta/$ref/query" "$query"
expect "403 404" other POST /api/platform/pg-meta/default/query "$query"
expect "403 404" other GET "$members"
! grep -q "$ref" <<<"$(as other GET /api/platform/projects)" || fail "the list of projects shows one of another organization"
expect 403 other POST /api/platform/profile/access-tokens '{"name":"x","access":"write"}'
echo "an owner of another organization is a stranger here"

step "What a project keeps stays with it"
there=$(body_of "$(as other POST /api/platform/projects "{\"name\":\"There $mark\",\"organization_slug\":\"$other\"}")" | json "d['ref']")
for attempt in $(seq 60); do
  [ "$(body_of "$(as other GET "/api/platform/projects/$there/status")" | json "d.get('status')")" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 60 ] || fail "the second project was not ready after 5 minutes"
  sleep 5
done
query_named() { # name, SQL, ID
  printf '{"id":"%s","type":"sql","name":"%s","visibility":"user","folder_id":null,"content":{"sql":"%s","content_id":"%s","schema_version":"1.0"}}' "$3" "$1" "$2" "$3"
}
any=11111111-1111-4111-8111-111111111111
content=/api/platform/projects/$ref/content
content_there=/api/platform/projects/$there/content
saved=$(body_of "$(as developer PUT "$content" "$(query_named "Orders $mark" "select 'of $ref'" $any)")" | json "d['id']")
expect 200 developer GET "$content/item/$saved"
expect 403 reader GET "$content/item/$saved"
names=$(as reader GET "$content")$(as reader GET "$content/folders")
grep -q "Orders $mark" <<<"$names" || fail "a read-only person does not see the names of saved queries"
! grep -q "of $ref" <<<"$names" || fail "a list of saved queries shows their SQL to a read-only person"
expect 403 reader PUT "$content" "$(query_named "Reader $mark" "select 1" $any)"
expect 403 reader DELETE "$content?ids=$saved"
! grep -q "Orders $mark" <<<"$(as other GET "$content_there")$(as other GET "$content_there/folders?name=Orders")" ||
  fail "a saved query is listed in a project of another organization"
expect 404 other GET "$content_there/item/$saved"
as other PUT "$content_there" "$(query_named "Orders $mark" "select 'of $there'" "$saved")" >/dev/null
as other DELETE "$content_there?ids=$saved" >/dev/null
grep -q "of $ref" <<<"$(as developer GET "$content/item/$saved")" || fail "another organization changed a saved query"
expect 403 other GET "$content_there/unassigned"
expect 403 admin GET "$content/unassigned"
expect 200 owner GET "$content/unassigned"
gateway=$(body_of "$(as admin POST "/api/v1/projects/$ref/storage/gateways" "{\"name\":\"G $mark\",\"endpoint_url\":\"https://files.example.com\",\"access_key\":\"access\",\"secret_key\":\"secret-$mark\"}")" | json "d['id']")
for try in "PATCH|$gateway|{\"name\":\"x\"}" "DELETE|$gateway|" "GET|$gateway/buckets|" "GET|$gateway/files?bucket=b|" \
  "POST|$gateway/presign|{\"bucket\":\"b\",\"key\":\"k\"}"; do
  IFS='|' read -r method what body <<<"$try"
  answer=$(as other "$method" "/api/v1/projects/$there/storage/gateways/$what" "$body")
  [[ "$(status_of "$answer")" != 2* ]] || fail "$method of a storage gateway worked through another project"
  ! grep -q "secret-$mark" <<<"$answer" || fail "a storage gateway showed its key through another project"
done
grep -q "G $mark" <<<"$(as admin GET "/api/v1/projects/$ref/storage/gateways")" || fail "the storage gateway is gone"
worker=$(body_of "$(as admin POST "/api/v1/projects/$ref/compute/nodes" "{\"name\":\"W $mark\"}")")
worker_there=$(body_of "$(as other POST "/api/v1/projects/$there/compute/nodes" "{\"name\":\"T $mark\"}")")
expect 404 other DELETE "/api/v1/projects/$there/compute/nodes/$(json "d['id']" <<<"$worker")"
expect 201 admin POST "/api/v1/projects/$ref/compute/tasks" "{\"title\":\"task-$mark\",\"command\":\"true\"}"
beat() { # worker, the name it gives itself
  as nobody POST /api/v1/projects/default/compute/heartbeat \
    "{\"node_id\":\"$2\",\"auth_token\":\"$(json "d['auth_token']" <<<"$1")\"}"
}
for name in "$(json "d['node_id']" <<<"$worker_there")" "another-$mark"; do
  ! grep -q "task-$mark" <<<"$(beat "$worker_there" "$name")" || fail "a worker got a task of another project"
done
grep -q "task-$mark" <<<"$(beat "$worker" "$(json "d['node_id']" <<<"$worker")")" || fail "a worker did not get the task of its own project"
chats=project-copilot/sessions
chat=$(body_of "$(as admin GET "/api/platform/project-api/$ref/$chats")" | json "d['session']['id']")
# Copilot keeps no question that it cannot answer, and this project has no model
sql "insert into _socket_metadata.copilot_messages (id, session_id, role, content) values ('message-$mark', '$chat', 'user', 'private $mark')" >/dev/null
expect 404 other POST "/api/platform/project-api/$there/$chats/$chat/chat" '{"message":"hello"}'
as other DELETE "/api/platform/project-api/$there/$chats/$chat" >/dev/null
! grep -q "private $mark" <<<"$(as other GET "/api/platform/project-api/$there/$chats/$chat/messages")" || fail "a chat can be read through another project"
grep -q "private $mark" <<<"$(as admin GET "/api/platform/project-api/$ref/$chats/$chat/messages")" || fail "a chat was changed through another project"
expect 200 other DELETE "/api/platform/projects/$there"
echo "saved queries, storage gateways, workers and chats answer in their own project only"

step "Rows written into the database by hand give nobody anything"
reader_id=$(body_of "$(as reader GET /api/self-hosted/me)" | json "d['id']")
role_of_reader() { body_of "$(as reader GET /api/self-hosted/me)" | json "[o['role_id'] for o in d['organizations'] if o['slug'] != '$other']"; }
sql "update _socket_metadata.organization_members set role_id = 1 where gotrue_id = '$reader_id'"
sleep 35 # what Studio knows of people is read again after this
expect "401 403" reader POST "/api/platform/pg-meta/$ref/query" "$query"
expect "401 403" reader POST /api/platform/profile/access-tokens '{"name":"x","access":"write"}'
sql "update _socket_metadata.organization_members set role_id = 4 where gotrue_id = '$reader_id'"
echo "a role changed in the database counts for nothing"

step "Changing a role and removing a person work at once"
developer_id=$(body_of "$(as developer GET /api/self-hosted/me)" | json "d['id']")
expect 200 server POST "$members/$developer_id/roles/4"
expect 403 developer POST "/api/platform/pg-meta/$ref/query" "$query"
expect 200 server DELETE "$members/$developer_id"
expect "401 403" developer GET "/api/platform/projects/$ref"
echo "both were in force with the next request"

step "Two-step sign-in"
expect 403 admin POST /api/self-hosted/two-step '{"action":"start","password":"not the password"}'
secret=$(body_of "$(as admin POST /api/self-hosted/two-step '{"action":"start","password":"a-long-password-of-admin"}')" | json "d['secret']")
expect 400 admin POST /api/self-hosted/two-step '{"action":"confirm","code":"000000"}'
answer=$(as admin POST /api/self-hosted/two-step "{\"action\":\"confirm\",\"code\":\"$(totp "$secret" -1)\"}")
[ "$(status_of "$answer")" = 200 ] || fail "turning it on answered $answer"
recovery=$(body_of "$answer" | json "d['recovery_codes'][0]")
[ -z "$(sql "select 1 from _socket_metadata.dashboard_users where to_jsonb(dashboard_users)::text like '%$secret%'")" ] || fail "the secret can be read in the database"
sign_in_admin() { as fresh POST /api/self-hosted/sign-in "$(login_body "admin-$mark@example.com" a-long-password-of-admin)"; }
ticket=$(body_of "$(sign_in_admin)" | json "d['ticket']")
expect 401 fresh GET /api/self-hosted/me
expect 401 fresh POST /api/self-hosted/sign-in "{\"ticket\":\"$ticket\",\"code\":\"000000\"}"
code=$(totp "$secret")
expect 200 fresh POST /api/self-hosted/sign-in "{\"ticket\":\"$ticket\",\"code\":\"$code\"}"
expect 200 fresh GET /api/self-hosted/me
ticket=$(body_of "$(sign_in_admin)" | json "d['ticket']")
expect 401 again POST /api/self-hosted/sign-in "{\"ticket\":\"$ticket\",\"code\":\"$code\"}"
expect 200 again POST /api/self-hosted/sign-in "{\"ticket\":\"$ticket\",\"code\":\"$recovery\"}"
ticket=$(body_of "$(sign_in_admin)" | json "d['ticket']")
expect 401 third POST /api/self-hosted/sign-in "{\"ticket\":\"$ticket\",\"code\":\"$recovery\"}"
echo "the password alone opens nothing, and a code works once"

step "The way back in from the server"
./reset-dashboard-login.sh | grep -q "admin-$mark@example.com" || fail "the script does not list the logins"
./reset-dashboard-login.sh --two-step-off "admin-$mark@example.com" >/dev/null
answer=$(sign_in_admin)
[ "$(status_of "$answer")" = 200 ] && [ "$(body_of "$answer" | json "d.get('two_step')")" = None ] || fail "two-step is still on: $answer"
expect 200 fresh GET /api/self-hosted/me
expect 401 admin GET /api/self-hosted/me
./reset-dashboard-login.sh --sign-out everyone >/dev/null
sleep 1
expect "200 401" server POST /api/self-hosted/sign-in "$(login_body wrong wrong)"
expect 401 owner GET /api/self-hosted/me
expect 200 server POST /api/self-hosted/sign-in "$(login_body "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")"
echo "two-step off for one, and everyone signed out"

step "The audit log knows who did what"
audit=$(body_of "$(as server GET "/api/platform/organizations/default-org-slug/audit?iso_timestamp_start=$(date -u -d '-1 hour' +%Y-%m-%dT%H:%M:%SZ)&iso_timestamp_end=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)")")
grep -q "admin-$mark@example.com" <<<"$audit" || fail "the audit log does not name the people: ${audit:0:300}"
for hidden in "$secret" a-long-password-of-admin "$recovery" "$key"; do
  ! grep -qF -- "$hidden" <<<"$audit" || fail "the audit log holds a secret"
done
expect 200 server DELETE "/api/platform/projects/$ref"
printf '\nLogins for each person work on %s.\n' "$(uname -m)"
