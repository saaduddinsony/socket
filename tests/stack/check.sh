#!/usr/bin/env bash
# Runs a started Socket stack through what a client does on day one, on whatever
# processor this machine has: sign in, create a project, store a file, back up, restore, undo,
# branch and merge.
#
#   tests/stack/check.sh            in the folder with docker-compose.yml and .env
#
# It creates a project and restores it, so it is for a throwaway install only.
# NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
skip=${SKIP_SERVICES:-}
jar=$(mktemp)
work=$(mktemp -d)
trap 'rm -rf "$jar" "$work"' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
# method, path, optional JSON body. Prints the body, then the status on the last line.
studio() {
  local method=$1 path=$2 body=${3:-}
  curl -sS -b "$jar" -c "$jar" -X "$method" -w '\n%{http_code}' \
    ${body:+-H 'Content-Type: application/json' -d "$body"} "$base$path"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }

# Starts a backup of project $1. A scheduled backup of a new project can be running
# at that moment, so "already running" is waited out.
start_backup() {
  local attempt answer
  for attempt in $(seq 30); do
    answer=$(studio POST "/api/platform/database/$1/backups")
    [ "$(status_of "$answer")" = 409 ] || break
    sleep 2
  done
  [ "$(status_of "$answer")" = 202 ] || fail "backup answered $(status_of "$answer"): $(body_of "$answer")"
}

step "Machine: $(uname -m), $(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')"

step "Every container runs an image built for this processor"
arch=$(docker version --format '{{.Server.Arch}}')
for container in $(docker compose ps -q); do
  name=$(docker inspect -f '{{.Name}}' "$container")
  image_arch=$(docker image inspect -f '{{.Architecture}}' "$(docker inspect -f '{{.Image}}' "$container")")
  [ "$image_arch" = "$arch" ] || fail "$name runs a $image_arch image on a $arch machine"
done
echo "all $arch"

step "Every service becomes healthy"
for attempt in $(seq 90); do
  # A service that does one job and stops, such as storage-migrate, is fine once it has
  # ended without an error.
  bad=$(docker compose ps -a --format '{{.Service}} {{.State}} {{.ExitCode}} {{.Health}}' |
    awk -v skip=" $skip " '{ if (index(skip, " " $1 " ")) next; if ($2 == "exited" && $3 == 0) next; if ($2 != "running" || ($4 != "" && $4 != "healthy")) print }')
  [ -z "$bad" ] && break
  [ "$attempt" -lt 90 ] || { docker compose ps -a; fail "not healthy after 7 minutes: $bad"; }
  sleep 5
done
docker compose ps --format '{{.Service}}: {{.Status}}'

step "The dashboard is closed until someone signs in"
for attempt in $(seq 10); do # the gateway asks every second whether Studio is there
  answer=$(studio GET /api/platform/projects)
  [ "$(status_of "$answer")" = 503 ] || break
  sleep 1
done
[ "$(status_of "$answer")" = 401 ] || fail "expected 401 signed out, got $(status_of "$answer")"

step "Sign in"
login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
answer=$(studio POST /api/self-hosted/sign-in "$login")
[ "$(status_of "$answer")" = 200 ] || fail "sign-in answered $(status_of "$answer")"
answer=$(studio GET /api/platform/projects)
[ "$(status_of "$answer")" = 200 ] || fail "project list answered $(status_of "$answer") after sign-in"

step "A second server joins over the encrypted link"
# The second server is a container on this machine. It calls the gateway the way a
# server elsewhere would, by the gateway's name on the Docker network.
network=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' default-kong | awk '{print $1}')
docker rm -f socket-node >/dev/null 2>&1 || true
docker volume rm socket-node >/dev/null 2>&1 || true
answer=$(studio POST /api/self-hosted/servers '{"name":"Stack check server","location":"Frankfurt, Germany","coordinates":"50.11,8.68","hub":"http://default-kong:8000"}')
[ "$(status_of "$answer")" = 201 ] || fail "adding a server answered $(status_of "$answer"): $(body_of "$answer")"
server=$(body_of "$answer" | json "d['server']['id']")
command=$(body_of "$answer" | json "d['command']")
[[ $command == "docker run -d --name socket-node "* ]] || fail "unexpected join command"
# Exactly the command the dashboard shows, plus the network that makes this machine's gateway reachable
eval "${command/docker run -d/docker run -d --network $network}" >/dev/null
for attempt in $(seq 30); do
  listed=$(body_of "$(studio GET /api/self-hosted/servers)")
  state=$(json "next((s['state'] for s in d['servers'] if s['id'] == '$server'), 'missing')" <<<"$listed")
  health=$(json "next((bool(s['health']) for s in d['servers'] if s['id'] == '$server'), False)" <<<"$listed")
  [ "$state" = connected ] && [ "$health" = True ] && break
  [ "$attempt" -lt 30 ] || { docker logs --tail 20 socket-node; docker logs --tail 20 default-cluster; fail "the server is $state after a minute"; }
  sleep 2
done
json "next('%s: %s, %s cores, %s MB memory, %s ms away' % (s['name'], s['health']['arch'], s['health']['cpu']['cores'], s['health']['memory']['total'] // 1048576, s['delayMs']) for s in d['servers'] if s['id'] == '$server')" <<<"$listed"
[ "$(json "d['servers'][0]['role']" <<<"$listed")" = main ] || fail "the main server is not listed first"
[ "$(json "next(s['health']['docker'] is not None for s in d['servers'] if s['id'] == '$server')" <<<"$listed")" = True ] ||
  fail "the joined server did not report its Docker version"

step "The link refuses everyone without a key"
code=$(curl -sS -o /dev/null -w '%{http_code}' "$base/socket-link/v1")
[ "$code" = 404 ] || fail "a plain request to the link answered $code"
# Anything below the link's address is not the link: it lands on the dashboard, which asks for a login
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$base/socket-link/v1/servers")
[ "$code" = 401 ] || [ "$code" = 404 ] || fail "the control door answered through the gateway ($code)"
# The join token was used up: the same command on another machine gets nothing
docker run --rm --network "$network" --user root -e SOCKET_HUB=http://default-kong:8000 \
  -e SOCKET_JOIN_TOKEN="$(sed -n 's/.*SOCKET_JOIN_TOKEN=\([^ ]*\).*/\1/p' <<<"$command")" \
  -e SOCKET_NODE_DATA=/tmp/second --entrypoint timeout \
  "$(docker inspect -f '{{.Config.Image}}' socket-node)" 25 node apps/studio/cluster/node.mjs >"$work/second.log" 2>&1 || true
grep -q "did not accept the join token" "$work/second.log" || { cat "$work/second.log"; fail "a used join token was not refused"; }
echo "plain requests, the control door and a used token are refused"

step "A removed server loses its link at once"
answer=$(studio DELETE "/api/self-hosted/servers/$server")
[ "$(status_of "$answer")" = 200 ] || fail "removing the server answered $(status_of "$answer")"
for attempt in $(seq 45); do
  docker logs socket-node 2>&1 | grep -q "did not accept this server" && break
  [ "$attempt" -lt 45 ] || { docker logs --tail 20 socket-node; fail "the removed server was not refused"; }
  sleep 2
done
[ "$(body_of "$(studio GET /api/self-hosted/servers)" | json "any(s['id'] == '$server' for s in d['servers'])")" = False ] || fail "the removed server is still listed"
docker rm -f socket-node >/dev/null
docker volume rm socket-node >/dev/null
echo "removed and refused"

step "The default project's API answers with its key"
anon=$(env_value ANON_KEY)
service=$(env_value SERVICE_ROLE_KEY)
for path in /auth/v1/settings /storage/v1/bucket; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $anon" -H "Authorization: Bearer $anon" "$base$path")
  [ "$code" = 200 ] || fail "$path answered $code"
  echo "$path 200"
done
# The root of the Data API lists every table and function: for the service key only
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $service" -H "Authorization: Bearer $service" "$base/rest/v1/")
[ "$code" = 200 ] || fail "/rest/v1/ answered $code with the service key"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $anon" -H "Authorization: Bearer $anon" "$base/rest/v1/")
[ "$code" = 403 ] || fail "/rest/v1/ answered $code with the public key, expected 403"
echo "/rest/v1/ 200 with the service key, 403 with the public key"

step "An access token works for the Supabase CLI and AI tools, and only reads"
answer=$(studio POST /api/platform/profile/access-tokens '{"name":"stack check"}')
[ "$(status_of "$answer")" = 201 ] || fail "creating an access token answered $(status_of "$answer")"
token_id=$(body_of "$answer" | json 'd["id"]')
token=$(body_of "$answer" | json 'd["token"]')
code=$(curl -sS -o /dev/null -w '%{http_code}' "$base/v1/projects")
[ "$code" = 401 ] || fail "/v1/projects answered $code without a token, expected 401"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $service" "$base/v1/projects")
[ "$code" = 401 ] || fail "/v1/projects answered $code with the service key, expected 401"
cli_ref=$(curl -sS -H "Authorization: Bearer $token" "$base/v1/projects" |
  json 'next(p["ref"] for p in d if p["socket_ref"] == "default")')
code=$(curl -sS -o "$work/types" -w '%{http_code}' -H "Authorization: Bearer $token" "$base/v1/projects/$cli_ref/types/typescript")
[ "$code" = 200 ] && grep -q 'export type Database' "$work/types" || fail "generated types answered $code"
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -d '{"query":"create table public.stack_check_refused (id int)"}' "$base/v1/projects/$cli_ref/database/query")
[ "$code" = 400 ] || fail "a read-only token's write answered $code, expected 400"
read_sql() {
  curl -sS -X POST -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    -d "{\"query\":\"$1\"}" "$base/v1/projects/$cli_ref/database/query"
}
sql_login=$(read_sql 'select 1; select session_user as name' | json 'd[0]["name"]')
[[ "$sql_login" == cli_login_* ]] || fail "a read-only token ran its SQL as $sql_login"
read_sql 'begin read write; create extension if not exists tcn; commit' >/dev/null
code=$(docker exec default-db psql -U supabase_admin -d postgres -Atc "select count(*) from pg_extension where extname = 'tcn'")
[ "$code" = 0 ] || fail "a read-only token added an extension"
mcp() {
  curl -sS -o "$work/mcp" -w '%{http_code}' -X POST -H "Authorization: Bearer $token" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' "$base/mcp$1"
}
code=$(mcp '')
[ "$code" = 200 ] && grep -q execute_sql "$work/mcp" || fail "/mcp answered $code with a token"
code=$(mcp '?read_only=false')
[ "$code" = 403 ] || fail "/mcp let a read-only token ask for writing ($code), expected 403"
answer=$(studio DELETE "/api/platform/profile/access-tokens/$token_id")
[ "$(status_of "$answer")" = 200 ] || fail "deleting the token answered $(status_of "$answer")"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$base/v1/projects")
[ "$code" = 401 ] || fail "a deleted token still answered $code"
code=$(docker exec default-db psql -U supabase_admin -d postgres -Atc "select count(*) from pg_roles where rolname = '$sql_login'")
[ "$code" = 0 ] || fail "the database login of a deleted token is still there"
echo "/v1 and /mcp: token let in, service key and no key refused on /v1, writes refused, deleted token refused"

step "The management API honours token scope and the 501 contract"
make_token() { body_of "$(studio POST /api/platform/profile/access-tokens "{\"name\":\"$1\",\"access\":\"$2\"}")"; }
drop_token() { studio DELETE "/api/platform/profile/access-tokens/$1" >/dev/null; }
mgmt() { curl -sS -o "$work/mgmt" -w '%{http_code}' "$@"; }

# A write-scoped token may change the database. A temporary table proves it writes without
# depending on CREATE on the public schema, which the token's limited login may not hold.
wt=$(make_token 'stack check write' write)
wtok=$(json 'd["token"]' <<<"$wt"); wtid=$(json 'd["id"]' <<<"$wt")
code=$(mgmt -X POST -H "Authorization: Bearer $wtok" -H 'Content-Type: application/json' \
  -d '{"query":"create temporary table stack_check_w (id int); insert into stack_check_w values (1),(2); select count(*)::int as n from stack_check_w"}' \
  "$base/v1/projects/$cli_ref/database/query")
{ [ "$code" = 200 ] || [ "$code" = 201 ]; } || fail "a write token's write answered $code, expected 200/201"
n=$(json 'd[0]["n"]' <"$work/mgmt")
[ "$n" = 2 ] || fail "a write token's insert returned $n, expected 2"
# A write token lacks api_keys_read: it sees the names of the function secrets and changes none.
code=$(mgmt -X POST -H "Authorization: Bearer $wtok" -H 'Content-Type: application/json' \
  -d '[{"name":"STACK_CHECK_W","value":"not-to-be-kept"}]' "$base/v1/projects/$cli_ref/secrets")
[ "$code" = 403 ] || fail "a write token set a function secret ($code), expected 403"
code=$(mgmt -H "Authorization: Bearer $wtok" "$base/v1/projects/$cli_ref/secrets")
[ "$code" = 200 ] || fail "listing the names of the secrets answered $code, expected 200"
if grep -q 'STACK_CHECK_W\|not-to-be-kept' "$work/mgmt"; then fail "the write token's secret was kept"; fi
[ "$(json "[s['value'] for s in d if s['value']]" <"$work/mgmt")" = "[]" ] || fail "the list of secrets shows a value"
# Every route Socket does not offer answers 501, not 404 or 200.
code=$(mgmt -H "Authorization: Bearer $wtok" "$base/v1/projects/$cli_ref/read-replicas")
[ "$code" = 501 ] || fail "an unsupported /v1 route answered $code, expected 501"
grep -q "management API has no" "$work/mgmt" || fail "the 501 body did not explain itself"
drop_token "$wtid"

# A full token manages the function secrets: set, list names (never the value), delete.
ft=$(make_token 'stack check full' full)
ftok=$(json 'd["token"]' <<<"$ft"); ftid=$(json 'd["id"]' <<<"$ft")
code=$(mgmt -X POST -H "Authorization: Bearer $ftok" -H 'Content-Type: application/json' \
  -d '[{"name":"STACK_CHECK","value":"a-secret-value-xyz"}]' "$base/v1/projects/$cli_ref/secrets")
[ "$code" = 201 ] || fail "setting a secret answered $code, expected 201"
mgmt -H "Authorization: Bearer $ftok" "$base/v1/projects/$cli_ref/secrets" >/dev/null
grep -q STACK_CHECK "$work/mgmt" || fail "the secret was not listed"
if grep -q a-secret-value-xyz "$work/mgmt"; then fail "the secret's value came back from the list"; fi
code=$(mgmt -X DELETE -H "Authorization: Bearer $ftok" -H 'Content-Type: application/json' \
  -d '["STACK_CHECK"]' "$base/v1/projects/$cli_ref/secrets")
[ "$code" = 200 ] || fail "deleting the secret answered $code, expected 200"
mgmt -H "Authorization: Bearer $ftok" "$base/v1/projects/$cli_ref/secrets" >/dev/null
if grep -q STACK_CHECK "$work/mgmt"; then fail "the secret is still listed after a delete"; fi
drop_token "$ftid"
echo "/v1: write token writes but changes no secret, 501 for unknown routes, full token manages secrets without leaking values"

step "Logs: what the services wrote can be read in the dashboard, without keys in it"
# A key in an address is the usual way a secret ends up in a log
marker=stackcheck$RANDOM$RANDOM
curl -sS -o /dev/null "$base/rest/v1/?apikey=$anon&$marker=1"
logs_of() { studio GET "/api/platform/projects/$1/logs?search=$2&limit=50"; }
for attempt in $(seq 20); do
  answer=$(logs_of default "$marker")
  [ "$(status_of "$answer")" = 200 ] || fail "the logs answered $(status_of "$answer"): $(body_of "$answer")"
  [ "$(body_of "$answer" | json "len(d['lines'])")" -gt 0 ] && break
  [ "$attempt" -lt 20 ] || fail "the gateway request never showed up in the logs"
  sleep 3
done
body_of "$answer" | grep -q "apikey=\\[removed\\]&$marker=1" || fail "the key in the address was not removed: $(body_of "$answer")"
for secret in ANON_KEY SERVICE_ROLE_KEY JWT_SECRET POSTGRES_PASSWORD DASHBOARD_PASSWORD; do
  answer=$(studio GET "/api/platform/projects/default/logs?limit=1000")
  ! body_of "$answer" | grep -qF "$(env_value $secret)" || fail "$secret is readable in the logs"
done
code=$(curl -sS -o /dev/null -w '%{http_code}' "$base/api/platform/projects/default/logs")
[ "$code" = 401 ] || fail "the logs answered $code without the dashboard login"
answer=$(studio GET "/api/platform/projects/default/logs/chart")
[ "$(body_of "$answer" | json "d['status']['available']")" = True ] || fail "the log service is not available: $(body_of "$answer")"
echo "lines arrive, keys are removed, and the dashboard login is required"

step "Metrics for Grafana: the service key only"
service=$(env_value SERVICE_ROLE_KEY)
metrics=$(curl -sS -H "Authorization: Bearer $service" "$base/socket/v1/metrics")
grep -q '^socket_database_connections [0-9]' <<<"$metrics" || fail "no database measurements: $metrics"
grep -q '^socket_memory_total_bytes [0-9]' <<<"$metrics" || fail "no memory measurements"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $anon" "$base/socket/v1/metrics")
[ "$code" = 403 ] || fail "the anon key got $code from the metrics address"
code=$(curl -sS -o /dev/null -w '%{http_code}' "$base/socket/v1/metrics")
[ "$code" = 401 ] || fail "no key got $code from the metrics address"
echo "$(grep -c '^socket_' <<<"$metrics") measurements, closed to everything but the service key"

step "Logs are sent on to another tool, and only signed in"
# The Data API of this stack plays the other tool: Loki's format is one JSON object, which fits a table
sql() { studio POST /api/platform/pg-meta/default/query "$(python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1]}))' "$1")"; }
answer=$(sql "create table if not exists public.stackcheck_log_lines (streams jsonb); notify pgrst, 'reload schema';")
[ "$(status_of "$answer")" = 200 ] || fail "could not make the table that receives lines: $(body_of "$answer")"
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$base/api/platform/projects/default/logs/destinations")
[ "$code" = 401 ] || fail "adding a destination answered $code without the dashboard login"
answer=$(studio POST /api/platform/projects/default/logs/destinations \
  '{"name":"check","kind":"http","url":"http://logs:9428/insert/jsonline"}')
[ "$(status_of "$answer")" = 400 ] || fail "the log store itself was taken as a destination: $(status_of "$answer")"
answer=$(studio POST /api/platform/projects/default/logs/destinations "$(python3 -c '
import json, sys
print(json.dumps({"name": "Stack check", "kind": "loki", "url": "http://kong:8000/rest/v1/stackcheck_log_lines",
                  "headers": {"apikey": sys.argv[1], "Authorization": "Bearer " + sys.argv[1]}}))' "$service")")
[ "$(status_of "$answer")" = 201 ] || fail "adding a destination answered $(status_of "$answer"): $(body_of "$answer")"
! body_of "$answer" | grep -qF "$service" || fail "the destination's key came back to the dashboard"
drain=$(body_of "$answer" | json "d['id']")
for attempt in $(seq 10); do # the Data API needs a moment to see the new table
  answer=$(studio POST "/api/platform/projects/default/logs/destinations/$drain/test" '{}')
  [ "$(body_of "$answer" | json "d['delivered']")" = True ] && break
  [ "$attempt" -lt 10 ] || fail "the test line did not get through: $(body_of "$answer")"
  sleep 2
done
marker=stackcheck$RANDOM$RANDOM
curl -sS -o /dev/null "$base/rest/v1/?apikey=$anon&$marker=1"
for attempt in $(seq 30); do
  received=$(curl -sS -H "apikey: $service" -H "Authorization: Bearer $service" "$base/rest/v1/stackcheck_log_lines?select=streams")
  grep -q "$marker" <<<"$received" && break
  [ "$attempt" -lt 30 ] || fail "the line never reached the other tool: $(body_of "$(studio GET /api/platform/projects/default/logs/destinations)")"
  sleep 3
done
! grep -qF "$anon" <<<"$received" || fail "a key was sent on to the other tool"
answer=$(studio GET /api/platform/projects/default/logs/destinations)
[ "$(body_of "$answer" | json "d['destinations'][0]['linesSent'] > 0")" = True ] || fail "the sent lines were not counted: $(body_of "$answer")"
! body_of "$answer" | grep -qF "$service" || fail "the destination's key is readable in the list"
answer=$(studio DELETE "/api/platform/projects/default/logs/destinations/$drain")
[ "$(status_of "$answer")" = 200 ] || fail "removing the destination answered $(status_of "$answer")"
sql "drop table if exists public.stackcheck_log_lines; notify pgrst, 'reload schema';" >/dev/null
echo "the line arrived in Loki's format, without keys, and the destination's own key stays on the server"

step "Issues: a stopped service is listed, one alert when it begins and one when it is over"
code=$(curl -sS -o /dev/null -w '%{http_code}' "$base/api/platform/issues")
[ "$code" = 401 ] || fail "the issues list answered $code without the dashboard login"
code=$(curl -sS -o /dev/null -w '%{http_code}' -X PUT -H 'Content-Type: application/json' -d '{}' "$base/api/platform/issues/alerts")
[ "$code" = 401 ] || fail "changing alerts answered $code without the dashboard login"
# The Data API of this stack plays the tool that receives alerts
sql "create table if not exists public.stackcheck_alerts (text text, content text, source text, server text, event text, issue jsonb); notify pgrst, 'reload schema';" >/dev/null
answer=$(studio PUT /api/platform/issues/alerts '{"webhookUrl":"","emailTo":""}')
[ "$(status_of "$answer")" = 200 ] || fail "clearing the alert settings answered $(status_of "$answer"): $(body_of "$answer")"
body_of "$answer" | json "d['cannotSend']" | grep -q 'No alert can be sent' || fail "nothing is set up, and the dashboard does not say so: $(body_of "$answer")"
answer=$(studio PUT /api/platform/issues/alerts "$(python3 -c '
import json, sys
print(json.dumps({"webhookUrl": "http://kong:8000/rest/v1/stackcheck_alerts", "emailTo": "",
                  "webhookHeaders": {"apikey": sys.argv[1], "Authorization": "Bearer " + sys.argv[1]}}))' "$service")")
[ "$(status_of "$answer")" = 200 ] || fail "saving the webhook answered $(status_of "$answer"): $(body_of "$answer")"
! body_of "$answer" | grep -qF "$service" || fail "the webhook's key came back to the dashboard"
for attempt in $(seq 10); do
  answer=$(studio POST /api/platform/issues/alerts/test '{}')
  [ "$(body_of "$answer" | json "d['delivered']")" = True ] && break
  [ "$attempt" -lt 10 ] || fail "the test alert did not get through: $(body_of "$answer")"
  sleep 2
done
alerts_for() { # event: prints how many alerts about image resizing arrived
  curl -sS -H "apikey: $service" -H "Authorization: Bearer $service" \
    "$base/rest/v1/stackcheck_alerts?select=text&event=eq.$1&text=like.*Image%20resizing*" | json "len(d)"
}
issue_state() { # prints open, over or none for the image resizing problem
  body_of "$(studio GET /api/platform/issues)" | json "next(('over' if i['endedAt'] else 'open' for i in d['issues'] if 'Image resizing' in i['title']), 'none')"
}
docker stop default-imgproxy >/dev/null
for attempt in $(seq 40); do
  [ "$(issue_state)" = open ] && [ "$(alerts_for opened)" -ge 1 ] && break
  [ "$attempt" -lt 40 ] || { docker start default-imgproxy >/dev/null; fail "the stopped service was not listed or no alert arrived: $(body_of "$(studio GET /api/platform/issues)")"; }
  sleep 5
done
docker start default-imgproxy >/dev/null
for attempt in $(seq 60); do
  [ "$(issue_state)" = over ] && [ "$(alerts_for ended)" -ge 1 ] && break
  [ "$attempt" -lt 60 ] || fail "the problem did not end after the service was started again: $(body_of "$(studio GET /api/platform/issues)")"
  sleep 5
done
[ "$(alerts_for opened)" = 1 ] || fail "$(alerts_for opened) alerts for one problem"
[ "$(alerts_for ended)" = 1 ] || fail "$(alerts_for ended) alerts for the end of one problem"
studio PUT /api/platform/issues/alerts '{"webhookUrl":"","emailTo":""}' >/dev/null
sql "drop table if exists public.stackcheck_alerts; notify pgrst, 'reload schema';" >/dev/null
echo "listed while it lasted, one alert at the start and one at the end, and the dashboard says when nothing can be sent"
step "Realtime stores a message that a client can be sent later"
topic="stack-check-$$"
for try in "$service 202" "$anon 403"; do
  key=${try% *}
  code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "apikey: $key" -H "Authorization: Bearer $key" \
    -H 'Content-Type: application/json' -d '{"body": "missed"}' \
    "$base/realtime/v1/api/broadcast/$topic/events/note?private=true&persist=true")
  [ "$code" = "${try##* }" ] || fail "storing a message answered $code, expected ${try##* }"
done
for attempt in $(seq 10); do
  answer=$(studio POST /api/platform/pg-meta/default/query \
    "{\"query\": \"select count(*)::int as n from realtime.messages where topic = '$topic' and private and expires_at > now() at time zone 'utc'\"}")
  [ "$(body_of "$answer" | json "d[0]['n']" 2>/dev/null)" = 1 ] && break
  [ "$attempt" -lt 10 ] || fail "the message was not stored: $(body_of "$answer")"
  sleep 1
done
code=$(curl -sS -b "$jar" -o /dev/null -w '%{http_code}' "$base/project/default/realtime/replay")
[ "$code" = 200 ] || fail "the Replay page answered $code"
echo "stored with the service key, refused with the public key"

function_answers() { # waits until the function "stack-check" answers
  local body
  for attempt in $(seq 40); do
    body=$(curl -sS -H "Authorization: Bearer $anon" "$base/functions/v1/stack-check" || true)
    [[ $body == *'"stack":"ok"'* ]] && return 0
    sleep 3
  done
  fail "the server function did not answer: $body"
}

step "A server function is deployed and answers"
service=$(env_value SERVICE_ROLE_KEY)
code=$(curl -sS -o /dev/null -w '%{http_code}' -X PUT -H "apikey: $service" -H 'Content-Type: application/json' \
  -d '{"files":{"index.ts":"Deno.serve(() => Response.json({ stack: \"ok\" }))"}}' \
  "$base/socket/v1/admin/functions/stack-check")
[ "$code" = 201 ] || [ "$code" = 200 ] || fail "deploying a function answered $code"
function_answers
code=$(curl -sS -o /dev/null -w '%{http_code}' "$base/functions/v1/stack-check")
[ "$code" = 401 ] || fail "a function answered $code to a call without a key"
echo "deployed, answers with a key, refuses without one"
step "The AI service answers the service key only"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $service" -H "Authorization: Bearer $service" "$base/api/agents")
[ "$code" = 200 ] || fail "/api/agents answered $code with the service key"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $anon" -H "Authorization: Bearer $anon" "$base/api/agents")
[ "$code" = 403 ] || fail "/api/agents answered $code with the public key, expected 403"
tables=$(docker exec default-db psql -U postgres -qtAc "select version_num from ai.alembic_version")
wanted=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' default-project-api | sed -n 's/^AI_SCHEMA_HEAD=//p')
[ -z "$wanted" ] || [ "$tables" = "$wanted" ] || fail "the AI tables are at $tables, the compose file says $wanted"
echo "/api/agents 200 with the service key, 403 with the public key; AI tables at $tables"

step "Terraform's part of /v1: its own kind of token changes settings, the others do not"
v1() { # token, method, path, optional JSON body. Prints the body, then the status on the last line.
  curl -sS -X "$2" -H "Authorization: Bearer $1" -w '\n%{http_code}' \
    ${4:+-H 'Content-Type: application/json' -d "$4"} "$base/v1$3"
}
new_token() { body_of "$(studio POST /api/platform/profile/access-tokens "{\"name\":\"stack check\",\"access\":\"$1\"}")" | json 'd["token"]'; }
manage=$(new_token manage)
full=$(new_token full)
for request in 'PATCH /projects/default/postgrest' 'GET /projects/default/config/auth' 'DELETE /projects/default' 'POST /projects'; do
  code=$(status_of "$(v1 "$full" ${request% *} "${request#* }" '{}')")
  [ "$code" = 403 ] || fail "$request answered $code for a token without that right, expected 403"
done
[ "$(status_of "$(v1 "$manage" POST /projects/default/database/query '{"query":"select 1"}')")" = 403 ] ||
  fail "the token for Terraform ran SQL"
[ "$(status_of "$(v1 "$manage" DELETE /projects/default)")" = 400 ] || fail "the first project could be deleted"
answer=$(v1 "$manage" PATCH /projects/default/postgrest '{"max_rows":1234}')
[ "$(status_of "$answer")" = 200 ] || fail "changing the row limit answered $(status_of "$answer"): $(body_of "$answer")"
[ "$(body_of "$(v1 "$manage" GET /projects/default/postgrest)" | json 'd["max_rows"]')" = 1234 ] || fail "the row limit was not saved"
v1 "$manage" PATCH /projects/default/postgrest '{"max_rows":0}' >/dev/null
answer=$(v1 "$manage" GET '/projects/default/health?services=auth&services=db&services=rest&services=storage&services=realtime')
[ "$(body_of "$answer" | json "all(s['healthy'] for s in d) and len(d)")" = 5 ] || fail "not every service answers: $(body_of "$answer")"
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -d '{}' "$base/socket/v1/stripe/webhook")
[ "$code" = 400 ] || fail "a message without the signature of Stripe answered $code, expected 400"
echo "settings changed with the right token only, no SQL with it, the first project stays"

step "Create a project with a stack of its own"
answer=$(studio POST /api/platform/projects '{"name":"Stack check","organization_slug":"default-org-slug"}')
case $(status_of "$answer") in 200 | 201) ;; *) fail "create answered $(status_of "$answer"): $(body_of "$answer")" ;; esac
# The project ID follows the name and can change. Containers, volumes and backups are
# named after the internal ID, which never changes.
ref=$(body_of "$answer" | json "d['ref']")
internal=$(body_of "$answer" | json "d.get('internal_ref') or d['ref']")
[[ $ref == stack-check* ]] || fail "unexpected project ID: $ref"
[[ $internal =~ ^[a-z]{20}$ ]] || fail "unexpected internal project ID: $internal"
for attempt in $(seq 60); do
  state=$(body_of "$(studio GET "/api/platform/projects/$ref/status")" | json "d.get('status')" || true)
  [ "$state" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 60 ] || { docker ps -a --filter "name=socket-$internal"; fail "project is $state after 5 minutes"; }
  sleep 5
done
echo "project $ref is ready"

step "The project's own database, Auth and Storage answer with its own key"
key=$(body_of "$(studio GET "/api/platform/projects/$ref/connection")" | json "d['service_role_key']")
api=$base/projects/$ref
project() { # method, path, curl arguments
  local method=$1 path=$2
  shift 2
  curl -sS -X "$method" -H "apikey: $key" -H "Authorization: Bearer $key" -w '\n%{http_code}' "$@" "$api$path"
}
fetch_file() { # Storage starts a little after the database, so allow it a minute
  local attempt code
  for attempt in $(seq 20); do
    code=$(curl -sS -H "apikey: $key" -H "Authorization: Bearer $key" -o "$work/back.bin" -w '%{http_code}' \
      "$api/storage/v1/object/files/folder/file.bin" || true)
    [ "$code" = 200 ] && return 0
    sleep 3
  done
  fail "reading the stored file answered $code"
}
sql() {
  studio POST "/api/platform/pg-meta/$ref/query" \
    "$(python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1]}))' "$1")"
}
answer=$(sql "create table public.notes (id int primary key, body text); insert into public.notes values (1, 'before the backup'); notify pgrst, 'reload schema';")
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 20); do
  answer=$(project GET '/rest/v1/notes?select=body')
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 20 ] || fail "Data API answered $(status_of "$answer"): $(body_of "$answer")"
  sleep 3
done
[ "$(body_of "$answer" | json "d[0]['body']")" = "before the backup" ] || fail "Data API returned $(body_of "$answer")"
answer=$(project POST /auth/v1/admin/users -H 'Content-Type: application/json' \
  -d '{"email":"someone@example.com","password":"a-long-test-password","email_confirm":true}')
[ "$(status_of "$answer")" = 200 ] || fail "creating a user answered $(status_of "$answer"): $(body_of "$answer")"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $anon" -H "Authorization: Bearer $anon" "$api/rest/v1/notes")
[ "$code" = 401 ] || [ "$code" = 403 ] || fail "the default project's key opened the new project ($code)"
for attempt in $(seq 20); do
  answer=$(logs_of "$ref" notes)
  [ "$(body_of "$answer" | json "len(d['lines'])")" -gt 0 ] && break
  [ "$attempt" -lt 20 ] || fail "the project's requests never showed up in its logs"
  sleep 3
done
[ "$(logs_of default "$ref" | sed '$d' | json "len([l for l in d['lines'] if l['fields'].get('path', '').startswith('/projects/')])")" = 0 ] ||
  fail "the project's gateway requests are filed under the default project"
echo "table, user and key separation work"

step "Send changes to another database with a pipeline"
pipelines=/api/platform/projects/$ref/pipelines
# The other database is the default project's own: this stack has no second Postgres
pipeline_body() {
  python3 -c 'import json,sys; print(json.dumps({"kind": "postgres", "name": "Check", "max_wal_mb": 256, "tables": [{"schema": "public", "name": "notes"}], "config": {"host": sys.argv[1], "database": "postgres", "user": "postgres", "password": sys.argv[2], "schema": "pipeline_check", "ssl": "disable"}}))' \
    "$1" "$(env_value POSTGRES_PASSWORD)"
}
sent_note() {
  body_of "$(studio POST /api/platform/pg-meta/default/query '{"query":"select string_agg(body, chr(44)) as body from pipeline_check.notes"}')" |
    json "d[0]['body'] if isinstance(d, list) else ''"
}
wait_for_note() {
  local attempt
  for attempt in $(seq 45); do
    [ "$(sent_note)" = "$1" ] && return 0
    sleep 2
  done
  fail "the pipeline did not bring \"$1\": $(body_of "$(studio GET "$pipelines")")"
}
answer=$(studio POST "$pipelines" "$(pipeline_body 127.0.0.1)")
[ "$(status_of "$answer")" = 400 ] || fail "a pipeline to the server itself answered $(status_of "$answer")"
if [ "$(env_value SOCKET_PIPELINES_PRIVATE_ADDRESSES)" = on ]; then
  # From an earlier run of this check: a pipeline leaves tables of another one alone
  studio POST /api/platform/pg-meta/default/query '{"query":"drop schema if exists pipeline_check cascade"}' >/dev/null
  answer=$(studio POST "$pipelines" "$(pipeline_body default-db)")
  [ "$(status_of "$answer")" = 200 ] || fail "creating a pipeline answered $(status_of "$answer"): $(body_of "$answer")"
  grep -qF "$(env_value POSTGRES_PASSWORD)" <<<"$answer" && fail "the answer holds the password of the destination"
  pipeline=$(body_of "$answer" | json "d['id']")
  wait_for_note "before the backup"
  sql "update public.notes set body = 'changed'" >/dev/null
  wait_for_note "changed"
  sql "update public.notes set body = 'before the backup'" >/dev/null
  wait_for_note "before the backup"
  echo "rows are copied, and a change arrives"
else
  answer=$(studio POST "$pipelines" "$(pipeline_body default-db)")
  [ "$(status_of "$answer")" = 400 ] || fail "a pipeline to a private address answered $(status_of "$answer")"
  pipeline=
  echo "private addresses are refused; set SOCKET_PIPELINES_PRIVATE_ADDRESSES=on to check a whole pipeline"
fi

step "Services that ask for no key are out of reach of the project's database"
"$(dirname "$0")/internal-only.sh" "socket-$internal-db"

step "A token for the default project gives nothing of this one"
SOCKET_JAR=$jar "$(dirname "$0")/other-projects.sh" "$internal"

step "API keys made in the dashboard open the project, and stop when deleted"
with_key() { # key, path: the status the project's API answers
  curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $1" -H "Authorization: Bearer $1" "$api$2" || true
}
answer=$(studio POST "/api/v1/projects/$ref/api-keys" '{"type":"secret","name":"stack_check_server"}')
[ "$(status_of "$answer")" = 201 ] || fail "making a secret key answered $(status_of "$answer"): $(body_of "$answer")"
made=$(body_of "$answer" | json "d['api_key']")
made_id=$(body_of "$answer" | json "d['id']")
[[ $made == sb_secret_* ]] || fail "the new key does not look like a secret key"
for attempt in $(seq 20); do
  code=$(with_key "$made" '/rest/v1/notes?select=body')
  [ "$code" = 200 ] && break
  [ "$attempt" -lt 20 ] || fail "the new key answered $code on the Data API"
  sleep 2
done
code=$(with_key "sb_secret_$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')" '/rest/v1/notes?select=body')
[ "$code" = 401 ] || fail "a made-up key answered $code, expected 401"
[ "$(status_of "$(studio DELETE "/api/v1/projects/$ref/api-keys/$made_id")")" = 200 ] || fail "deleting the key failed"
for attempt in $(seq 20); do
  code=$(with_key "$made" '/rest/v1/notes?select=body')
  [ "$code" = 401 ] && break
  [ "$attempt" -lt 20 ] || fail "the deleted key still answered $code"
  sleep 2
done
[ "$(status_of "$(project GET '/rest/v1/notes?select=body')")" = 200 ] || fail "the project's first key stopped working"
# Terraform makes several at the same moment
for name in at_once_a at_once_b at_once_c; do
  v1 "$manage" POST "/projects/$ref/api-keys" "{\"type\":\"secret\",\"name\":\"$name\"}" >"$work/$name" &
done
wait
for name in at_once_a at_once_b at_once_c; do
  [ "$(status_of "$(cat "$work/$name")")" = 201 ] || fail "one of three keys made at once: $(cat "$work/$name")"
  made=$(body_of "$(cat "$work/$name")" | json "d['api_key']")
  for attempt in $(seq 20); do
    code=$(with_key "$made" '/rest/v1/notes?select=body')
    [ "$code" = 200 ] && break
    [ "$attempt" -lt 20 ] || fail "a key made beside others answered $code"
    sleep 2
  done
done
echo "a new key works, a made-up key is refused, a deleted key stops, the first key still works, three at once work"

step "Server functions of the project: its own service, keys and address"
at_functions() { # curl arguments: the body and the status the project's function answers
  curl -sS -w '\n%{http_code}' "$@" "$api/functions/v1/stack-check" || true
}
project_function_answers() { # waits until the project's own function answers
  local answer attempt
  for attempt in $(seq 60); do
    answer=$(at_functions -H "Authorization: Bearer $key")
    [ "$(status_of "$answer")" = 200 ] && { body_of "$answer"; return 0; }
    sleep 3
  done
  fail "the project's function answered $(status_of "$answer"): $(body_of "$answer")"
}
cat >"$work/function.ts" <<'TS'
const reaches = async (hostname: string, port: number) => {
  try {
    const connecting = Deno.connect({ hostname, port })
    const connection = await Promise.race([
      connecting,
      new Promise<null>((done) => setTimeout(() => done(null), 3000)),
    ])
    connection?.close()
    return connection !== null
  } catch {
    return false
  }
}
Deno.serve(async () => {
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const answer = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/notes?select=body&id=eq.1`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  })
  const [note] = await answer.json()
  return Response.json({
    project: Deno.env.get('SOCKET_PROJECT_REF'),
    note: note?.body,
    secret: Deno.env.get('STACK_CHECK_SECRET'),
    inside: await Promise.all([
      reaches('default-db', 5432),
      reaches(`socket-${Deno.env.get('SOCKET_PROJECT_REF')}-db`, 5432),
      reaches('default-studio', 3000),
      reaches('default-provisioner', 3002),
    ]),
  })
})
TS
answer=$(project PUT /socket/v1/admin/functions/stack-check -H 'Content-Type: application/json' \
  -d "$(python3 -c 'import json,sys; print(json.dumps({"files": {"index.ts": open(sys.argv[1]).read()}}))' "$work/function.ts")")
[ "$(status_of "$answer")" = 201 ] || fail "saving a function while the service is off answered $(status_of "$answer"): $(body_of "$answer")"
answer=$(studio GET "/api/platform/functions/$ref/status")
[ "$(body_of "$answer" | json "(d['running'], d['reason'])")" = "(False, 'switched_off')" ] || fail "with the service off, the status is $(body_of "$answer")"
answer=$(studio POST "/api/platform/functions/$ref/secrets" '{"secrets":[{"name":"STACK_CHECK_SECRET","value":"of the project"}]}')
[[ $(status_of "$answer") == 20? ]] || fail "saving a secret answered $(status_of "$answer"): $(body_of "$answer")"
answer=$(studio PATCH "/api/platform/projects/$ref/services" '{"services":{"functions":true}}')
[[ $(status_of "$answer") == 20? ]] || fail "switching functions on answered $(status_of "$answer"): $(body_of "$answer")"
project_function_answers | json "(d['project'], d['note'], d['secret'], any(d['inside']))" |
  grep -qx "('$internal', 'before the backup', 'of the project', False)" ||
  fail "the project's function answered $(at_functions -H "Authorization: Bearer $key")"
[ "$(status_of "$(at_functions)")" = 401 ] || fail "the project's function answers without a key"
[ "$(status_of "$(at_functions -H "Authorization: Bearer $anon")")" = 401 ] || fail "the default project's key opens the project's function"
function_answers # the first project's function of the same name is still its own
for attempt in $(seq 10); do
  answer=$(studio GET "/api/platform/functions/$ref/items/stack-check/logs")
  [ "$(body_of "$answer" | json "len(d['lines']) > 0" 2>/dev/null)" = True ] && break
  [ "$attempt" -lt 10 ] || fail "the function's calls are not in its log: $(body_of "$answer")"
  sleep 2
done
echo "saved while off, answers once on, reads its own project, reaches nothing inside the server"

step "Deploy a function and set its secret the way the Supabase CLI does"
full=$(new_token full)
upload_function() { # token, slug: what "supabase functions deploy --use-api" sends
  curl -sS -w '\n%{http_code}' -X POST -H "Authorization: Bearer $1" "$base/v1/projects/$ref/functions/deploy?slug=$2" \
    -F "metadata={\"name\":\"$2\",\"entrypoint_path\":\"supabase/functions/$2/index.ts\",\"import_map_path\":\"supabase/functions/import_map.json\",\"verify_jwt\":false};type=application/json" \
    -F "file=@$work/cli-index.ts;filename=supabase/functions/$2/index.ts" \
    -F "file=@$work/cli-shared.ts;filename=supabase/functions/_shared/word.ts" \
    -F "file=@$work/cli-map.json;filename=supabase/functions/import_map.json"
}
cat >"$work/cli-index.ts" <<'TS'
import { word } from 'shared/word.ts'
Deno.serve(() => Response.json({ word, secret: Deno.env.get('STACK_CHECK_CLI') }))
TS
echo "export const word = 'from the CLI'" >"$work/cli-shared.ts"
echo '{"imports":{"shared/":"./_shared/"}}' >"$work/cli-map.json"
[ "$(status_of "$(upload_function "$(new_token write)" from-cli)")" = 403 ] || fail "a token without secret keys may deploy a function"
answer=$(upload_function "$full" from-cli)
[ "$(status_of "$answer")" = 201 ] || fail "deploying like the CLI answered $answer"
[ "$(body_of "$answer" | json "(d['slug'], d['status'], d['version'], d['import_map_path'])")" = "('from-cli', 'ACTIVE', 1, 'supabase/functions/import_map.json')" ] ||
  fail "the deployed function is described as $(body_of "$answer")"
answer=$(v1 "$full" POST "/projects/$ref/secrets" '[{"name":"STACK_CHECK_CLI","value":"set by the CLI"}]')
[ "$(status_of "$answer")" = 201 ] || fail "setting a secret like the CLI answered $answer"
for attempt in $(seq 20); do
  answer=$(curl -sS "$api/functions/v1/from-cli" || true)
  [ "$(json "(d['word'], d['secret'])" <<<"$answer" 2>/dev/null)" = "('from the CLI', 'set by the CLI')" ] && break
  [ "$attempt" -lt 20 ] || fail "the function deployed like the CLI answered $answer"
  sleep 2
done
curl -sS -H "Authorization: Bearer $full" "$base/v1/projects/$ref/functions/from-cli/body" | grep -q "from 'shared/word.ts'" || fail "the deployed files cannot be downloaded"
[ "$(body_of "$(v1 "$full" GET "/projects/$ref/functions")" | json "sorted(f['slug'] for f in d)")" = "['from-cli', 'stack-check']" ] || fail "the list of functions is wrong"
[ "$(status_of "$(v1 "$full" DELETE "/projects/$ref/functions/from-cli")")" = 200 ] || fail "deleting a function like the CLI failed"
echo "deployed with an import map and a shared file, reads its secret, downloaded, listed, deleted; a lesser token may not"

step "Replay in the project: a message is stored for a client that was away"
for try in "$key 202" "$(body_of "$(studio GET "/api/platform/projects/$ref/connection")" | json "d['anon_key']") 403"; do
  for attempt in $(seq 20); do # Realtime makes its tables at the first request for a project
    code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "apikey: ${try% *}" -H "Authorization: Bearer ${try% *}" \
      -H 'Content-Type: application/json' -d '{"body": "missed"}' \
      "$api/realtime/v1/api/broadcast/$topic/events/note?private=true&persist=true")
    [ "$code" = "${try##* }" ] && break
    [ "$attempt" -lt 20 ] || fail "storing a message in the project answered $code, expected ${try##* }"
    sleep 2
  done
done
for attempt in $(seq 10); do
  answer=$(sql "select count(*)::int as n from realtime.messages where topic = '$topic' and private and expires_at > now() at time zone 'utc'")
  [ "$(body_of "$answer" | json "d[0]['n'] > 0" 2>/dev/null)" = True ] && break
  [ "$attempt" -lt 10 ] || fail "the message was not stored in the project: $(body_of "$answer")"
  sleep 1
done
echo "stored in the project's own database with its service key, refused with its public key"

step "Upload a file and read it back"
head -c 300000 /dev/urandom >"$work/file.bin"
answer=$(project POST /storage/v1/bucket -H 'Content-Type: application/json' -d '{"id":"files","name":"files","public":false}')
[ "$(status_of "$answer")" = 200 ] || fail "creating a bucket answered $(status_of "$answer"): $(body_of "$answer")"
answer=$(project POST /storage/v1/object/files/folder/file.bin -H 'Content-Type: application/octet-stream' --data-binary "@$work/file.bin")
[ "$(status_of "$answer")" = 200 ] || fail "upload answered $(status_of "$answer"): $(body_of "$answer")"
fetch_file
cmp "$work/file.bin" "$work/back.bin" || fail "the file read back differs from the file uploaded"
echo "300 KB uploaded and read back unchanged"

step "Vectors and analytics tables, with the project's own key only"
graphql_answers() {
  answer=$(project POST /graphql/v1 -H 'Content-Type: application/json' -d '{"query":"{__typename}"}')
  [ "$(body_of "$answer" | json "d['data']['__typename']")" = Query ] || fail "GraphQL answered $(body_of "$answer") $1"
}
graphql_answers "in a new project"
storage_json() { # method, path below /storage/v1, optional JSON. Prints the body, fails on an error.
  local answer attempt
  # A restore starts Storage again, often at another address in the network. Each worker of
  # the gateway looks addresses up every 10 seconds, so one can still ask at the old one.
  for attempt in $(seq 10); do
    answer=$(project "$1" "/storage/v1$2" ${3:+-H 'Content-Type: application/json' -d "$3"})
    [ "$(status_of "$answer")" = 502 ] || break
    sleep 2
  done
  case $(status_of "$answer") in 2*) body_of "$answer" ;; *) fail "$1 $2 answered $(status_of "$answer"): $(body_of "$answer")" ;; esac
}
nearest_vectors() {
  storage_json POST /vector/QueryVectors \
    '{"vectorBucketName":"embeddings","indexName":"docs","queryVector":{"float32":[0.9,0.1,0]},"topK":2}' |
    json "' '.join(v['key'] for v in d['vectors'])"
}
vector_tables() { docker exec "$1" psql -U postgres -qtAc "select count(*) from pg_tables where schemaname = 'storage_vectors'"; }
in_default=$(vector_tables default-db)
storage_json POST /vector/CreateVectorBucket '{"vectorBucketName":"embeddings"}' >/dev/null
storage_json POST /vector/CreateIndex \
  '{"vectorBucketName":"embeddings","indexName":"docs","dataType":"float32","dimension":3,"distanceMetric":"cosine"}' >/dev/null
storage_json POST /vector/PutVectors '{"vectorBucketName":"embeddings","indexName":"docs","vectors":[
  {"key":"near","data":{"float32":[1,0,0]}},{"key":"far","data":{"float32":[0,1,0]}}]}' >/dev/null
[ "$(nearest_vectors)" = "near far" ] || fail "the closest vectors were: $(nearest_vectors)"
storage_json POST /iceberg/bucket '{"name":"lake"}' >/dev/null
storage_json POST /iceberg/v1/lake/namespaces '{"namespace":["app"],"properties":{}}' >/dev/null
storage_json POST /iceberg/v1/lake/namespaces/app/tables '{"name":"events","properties":{},"schema":
  {"type":"struct","fields":[{"id":1,"name":"id","type":"long","required":true}]}}' >/dev/null
analytics_table() {
  storage_json GET /iceberg/v1/lake/namespaces/app/tables/events | json "d['metadata']['schemas'][0]['fields'][0]['name']"
}
[ "$(analytics_table)" = id ] || fail "the analytics table has other columns"
# Deletes the table with its files, as the dashboard does
drop_analytics_table() {
  storage_json DELETE '/iceberg/v1/lake/namespaces/app/tables/events?purgeRequested=true' >/dev/null
  answer=$(project GET /storage/v1/iceberg/v1/lake/namespaces/app/tables/events)
  [ "$(status_of "$answer")" = 404 ] || fail "a deleted analytics table answered $(status_of "$answer")"
}
# Not with the default project's keys, and nothing of it in the default project
for path in /iceberg/bucket /iceberg/v1/lake/namespaces; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $service" -H "Authorization: Bearer $service" "$api/storage/v1$path")
  case $code in 2*) fail "the default project's key opened $path of the new project" ;; esac
done
[ "$(vector_tables "socket-$internal-db")" = 1 ] || fail "the vectors are not in the project's own database"
[ "$(vector_tables default-db)" = "$in_default" ] || fail "the default project's database holds the new project's vectors"
# The dashboard sees the same
answer=$(studio GET "/api/platform/storage/$ref/vector-buckets/embeddings/indexes")
[ "$(body_of "$answer" | json "(d['indexes'][0]['indexName'], d['indexes'][0]['dimension'])")" = "('docs', 3)" ] ||
  fail "the dashboard lists $(body_of "$answer")"
answer=$(studio GET "/api/platform/storage/$ref/analytics-buckets/lake/namespaces/app/tables/events")
[ "$(body_of "$answer" | json "(d['name'], d['rows'])")" = "('events', 0)" ] || fail "the dashboard shows $(body_of "$answer")"
# The catalog inside Storage answers to nobody but Storage
listening=$(docker exec "socket-$internal-storage" node -e "
  const {readFileSync:r,existsSync:e}=require('fs')
  const rows=['/proc/net/tcp','/proc/net/tcp6'].filter(e).flatMap(f=>r(f,'utf8').split('\n').slice(1)).map(l=>l.trim().split(/\s+/)).filter(l=>l[3]==='0A')
  console.log(rows.map(l=>l[1]).filter(a=>!a.startsWith('0100007F')&&!a.startsWith('0B00007F')).map(a=>parseInt(a.split(':')[1],16)).join(' '))")
[ "$listening" = 5000 ] || [ "$listening" = "5000 5001" ] || fail "Storage listens to others on: $listening"
echo "vectors found by distance, an analytics table made, both kept in the project"

step "Keep old versions of a file, bring one back, and preview a clean-up rule"
versions=/api/platform/storage/$ref/buckets/files
answer=$(studio PATCH "$versions/versions" '{"on":true}')
[ "$(status_of "$answer")" = 200 ] || fail "turning on old versions answered $(status_of "$answer"): $(body_of "$answer")"
answer=$(project PUT /storage/v1/object/files/folder/file.bin -H 'Content-Type: application/octet-stream' --data-binary 'replaced')
[ "$(status_of "$answer")" = 200 ] || fail "replacing the file answered $(status_of "$answer"): $(body_of "$answer")"
fetch_file
[ "$(cat "$work/back.bin")" = replaced ] || fail "the file was not replaced"
# The copy from before old versions were turned on is kept too
old=$(body_of "$(studio GET "$versions/objects/versions?path=folder/file.bin")" |
  json "next(v['versionId'] for v in d['versions'] if not v['current'])")
code=$(curl -sS -b "$jar" -o "$work/old.bin" -w '%{http_code}' "$base$versions/objects/versions/download?path=folder/file.bin&versionId=$old")
[ "$code" = 200 ] && cmp "$work/file.bin" "$work/old.bin" || fail "the old version differs from the first upload ($code)"
answer=$(studio POST "$versions/objects/versions/restore" "{\"path\":\"folder/file.bin\",\"versionId\":\"$old\"}")
[ "$(status_of "$answer")" = 200 ] || fail "bringing back the old version answered $(status_of "$answer"): $(body_of "$answer")"
fetch_file
cmp "$work/file.bin" "$work/back.bin" || fail "the file brought back differs from the first upload"
answer=$(studio GET "$versions/clean-up/preview?days=1&keep=0")
[ "$(body_of "$answer" | json "d['versions']")" = 0 ] || fail "a clean-up rule would remove versions made today: $(body_of "$answer")"
answer=$(studio PUT "$versions/clean-up" '{"days":1,"keep":0}')
[ "$(body_of "$answer" | json "(d['rule'], d['oldVersions']['count'])")" = "({'days': 1, 'keep': 0}, 2)" ] ||
  fail "after saving a clean-up rule: $(body_of "$answer")"
echo "replaced, read the old copy, brought it back; a rule of 1 day removes nothing on the first day"

step "A bucket can be deleted as soon as it is emptied"
for call in 'POST bucket {"id":"scratch","name":"scratch"}' 'POST object/scratch/a.txt "a"' 'POST bucket/scratch/empty {}' 'DELETE bucket/scratch {}'; do
  read -r method path body <<<"$call"
  answer=$(project "$method" "/storage/v1/$path" -H 'Content-Type: application/json' -d "$body")
  [ "$(status_of "$answer")" = 200 ] || fail "$method $path answered $(status_of "$answer"): $(body_of "$answer")"
done
echo "emptied and deleted"

step "GraphQL"
graphql_answers() {
  local attempt
  # The Data API reads the restored database again on its own, which takes a moment
  for attempt in $(seq 20); do
    answer=$(project POST /graphql/v1 -H 'Content-Type: application/json' -d '{"query":"{__typename}"}')
    [ "$(body_of "$answer" | json "d['data']['__typename']" 2>/dev/null)" = Query ] && return 0
    sleep 2
  done
  fail "GraphQL answered $(body_of "$answer") $1"
}
graphql_answers "in a new project"
echo "GraphQL answers an app"

step "SQL runs as the owner of the project, not as a superuser"
SOCKET_JAR=$jar tests/stack/owner-sql.sh "$ref" "socket-$internal-db"
SOCKET_JAR=$jar tests/stack/owner-sql.sh default default-db

step "A scheduled job in the project's database, to be in the backup"
answer=$(sql "create extension if not exists pg_cron; select cron.schedule('stack-check', '0 3 * * *', 'select 1');")
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "scheduling a job answered $(status_of "$answer"): $(body_of "$answer")"
jobs_of() { docker exec "$1" psql -U supabase_admin -d postgres -qtAc "select jobname from cron.job" 2>&1; }

step "A message queue in the project's database, to be in the backup"
answer=$(sql "create extension if not exists pgmq; select pgmq.create('stack_check'); select pgmq.send('stack_check', '{\"n\": 1}');")
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "making a queue answered $(status_of "$answer"): $(body_of "$answer")"
queue_works() { # says what the queue holds, then sends one more and takes it out again
  local answer
  answer=$(sql "select (select string_agg(message::text, ',') from pgmq.q_stack_check) as held, (select count(*)::int from pgmq.list_queues() where queue_name = 'stack_check') as listed, pgmq.delete('stack_check', pgmq.send('stack_check', '{}')) as works")
  [ "$(body_of "$answer" | json "(d[0]['held'], d[0]['listed'], d[0]['works'])" 2>/dev/null)" = "('{\"n\": 1}', 1, True)" ] ||
    fail "$1, the message queue answered $(body_of "$answer")"
}
queue_works "before the backup"

step "Keep a notebook, run it, and save over it"
notebooks=/api/platform/projects/$ref/notebooks
answer=$(studio POST "$notebooks" '{"name":"Check","cells":[{"id":"a","type":"sql","source":"select body from public.notes","view":"table"},{"id":"b","type":"markdown","source":"A note"}]}')
[ "$(status_of "$answer")" = 200 ] || fail "creating a notebook answered $(status_of "$answer"): $(body_of "$answer")"
notebook=$(body_of "$answer" | json "d['id']")
answer=$(studio POST "$notebooks/run" '{"sql":"select body from public.notes"}')
[ "$(body_of "$answer" | json "d['rows'][0]['body']")" = "before the backup" ] || fail "the query answered $(body_of "$answer")"
answer=$(studio POST "$notebooks/run" '{"sql":"delete from public.notes"}')
[ "$(status_of "$answer")" != 200 ] || fail "a notebook that only reads deleted rows"
[ "$(status_of "$(studio PATCH "$notebooks/$notebook" '{"name":"Check again","version":1}')")" = 200 ] || fail "saving failed"
[ "$(status_of "$(studio PATCH "$notebooks/$notebook" '{"name":"Older copy","version":1}')")" = 409 ] || fail "an older copy replaced a newer one"
[ "$(status_of "$(studio GET "/api/platform/projects/default/notebooks/$notebook")")" = 404 ] || fail "another project opened the notebook"
echo "a query reads and cannot delete, and an older copy cannot replace a newer one"

step "Socket's own key comes back when its row in the database is lost"
records() { docker exec default-db psql -X -U supabase_admin -d postgres -qtAc "$1"; }
keys=$(records "select string_agg(id, ',' order by id) from _socket_metadata.server_keys")
[ -n "$keys" ] || fail "there is no key in the database"
records "delete from _socket_metadata.server_keys"
docker restart default-studio >/dev/null
for attempt in $(seq 60); do
  [ "$(records "select string_agg(id, ',' order by id) from _socket_metadata.server_keys")" = "$keys" ] && break
  [ "$attempt" -lt 60 ] || fail "the key was not written again"
  sleep 2
done
# The project's keys are sealed with it
# The key is written before Studio answers its first request
for attempt in $(seq 30); do
  answer=$(studio GET "/api/platform/projects/$ref/connection" || true)
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 30 ] || fail "Studio answered $(status_of "$answer") after its restart: $(body_of "$answer")"
  sleep 2
done
[ "$(body_of "$answer" | json "d['service_role_key']")" = "$key" ] || fail "the project's key could not be opened with it"
echo "the key is back, and the project's own keys open with it"

step "Back up the project"
# A project runs one backup job at a time, and its first scheduled backup may be under way
wait_until_idle() {
  local attempt
  for attempt in $(seq 60); do
    [ "$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "d['socket']['running']")" = False ] && return 0
    sleep 3
  done
  fail "a backup job of the project did not finish in 3 minutes"
}
for attempt in $(seq 5); do
  wait_until_idle
  answer=$(studio POST "/api/platform/database/$ref/backups")
  [ "$(status_of "$answer")" = 409 ] || break
done
[ "$(status_of "$answer")" = 202 ] || fail "backup answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 30); do
  backup=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" |
    json "next((b['name'] for b in d['socket']['backups'] if b['kind'] == 'manual'), '')")
  [ -n "$backup" ] && break
  [ "$attempt" -lt 30 ] || fail "no backup after a minute"
  sleep 2
done
code=$(curl -sS -b "$jar" -o "$work/backup.dump" -w '%{http_code}' "$base/api/platform/database/$ref/backups/$backup")
[ "$code" = 200 ] && [ -s "$work/backup.dump" ] || fail "download answered $code"
echo "$backup, $(wc -c <"$work/backup.dump") bytes"

step "Change the data, then restore the backup"
answer=$(sql "update public.notes set body = 'after the backup'; create table public.made_later (id int);")
storage_json POST /vector/DeleteVectors '{"vectorBucketName":"embeddings","indexName":"docs","keys":["near"]}' >/dev/null
[ "$(nearest_vectors)" = far ] || fail "a deleted vector is still found"
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL answered $(status_of "$answer"): $(body_of "$answer")"
drop_analytics_table
./restore-backup.sh --project "$internal" "$backup" --yes
for attempt in $(seq 40); do
  answer=$(project GET '/rest/v1/notes?select=body')
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 40 ] || fail "Data API answered $(status_of "$answer") after the restore: $(body_of "$answer")"
  sleep 3
done
[ "$(body_of "$answer" | json "d[0]['body']")" = "before the backup" ] || fail "restore did not bring the row back: $(body_of "$answer")"
answer=$(sql "select to_regclass('public.made_later') is null as gone, (select count(*) from auth.users) as users")
body_of "$answer" | json "(d[0]['gone'], d[0]['users'])" | grep -qx "(True, 1)" || fail "after the restore: $(body_of "$answer")"
fetch_file
cmp "$work/file.bin" "$work/back.bin" || fail "the stored file changed during the restore"
[ "$(nearest_vectors)" = "near far" ] || fail "the deleted vector did not come back: $(nearest_vectors)"
[ "$(analytics_table)" = id ] || fail "the deleted analytics table did not come back"
graphql_answers "after the restore"
queue_works "after the restore"
tests_kept() { SOCKET_JAR=$jar tests/stack/owner-sql.sh "$@" kept; }
tests_kept "$ref" "socket-$internal-db"
# Right after a restore the gateway may still ask at the address Storage had before
for attempt in $(seq 10); do
  answer=$(studio GET "$versions/versions")
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 10 ] || fail "old versions after the restore answered $answer"
  sleep 3
done
kept=$(body_of "$answer" | json "(d['status'], d['oldVersions']['count'])")
[ "$kept" = "('ENABLED', 2)" ] || fail "old versions after the restore: $kept"
echo "row, table list, user, queue with its message, vectors, the deleted analytics table, the stored files and their old versions are as they were at the backup"

step "Restore the same backup from the dashboard, then undo it"
wait_for_job() { # restore, undo or pitr-on; the project, when it is another one
  local attempt state
  for attempt in $(seq 100); do
    state=$(body_of "$(studio GET "/api/platform/database/${2:-$ref}/backups")" |
      JOB="$1" json "'running' if d['socket']['running'] or d['socket']['job']['type'] != os.environ['JOB'] else d['socket']['job']['state'] + ' ' + str(d['socket']['job'].get('error'))" || true)
    [ "$state" = "done None" ] && return 0
    [ "$state" = running ] || [ -z "$state" ] || fail "the $1: $state"
    sleep 3
  done
  fail "the $1 did not finish in 5 minutes"
}
notes_body() {
  local attempt
  for attempt in $(seq 40); do
    answer=$(project GET '/rest/v1/notes?select=body')
    [ "$(status_of "$answer")" = 200 ] && { body_of "$answer" | json "d[0]['body']"; return 0; }
    sleep 3
  done
  fail "Data API answered $(status_of "$answer")"
}
answer=$(sql "update public.notes set body = 'after the backup'")
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL answered $(status_of "$answer"): $(body_of "$answer")"
# Storage was restarted by the restore above and may need a moment
for attempt in $(seq 20); do
  answer=$(project DELETE /storage/v1/object/files/folder/file.bin)
  case "$(status_of "$answer")" in 502 | 503) sleep 3 ;; *) break ;; esac
done
[ "$(status_of "$answer")" = 200 ] || fail "deleting the file answered $(status_of "$answer"): $(body_of "$answer")"
storage_json POST /iceberg/v1/lake/namespaces '{"namespace":["later"],"properties":{}}' >/dev/null
# The backup above may still be copying off the server
wait_until_idle
answer=$(studio POST "/api/platform/database/$ref/backups/restore" "{\"name\":\"$backup\",\"confirm\":\"wrong\"}")
[ "$(status_of "$answer")" = 400 ] || fail "a restore without the right confirmation answered $(status_of "$answer")"
answer=$(studio POST "/api/platform/database/$ref/backups/restore" "{\"name\":\"$backup\",\"confirm\":\"$ref\"}")
[ "$(status_of "$answer")" = 202 ] || fail "restore answered $(status_of "$answer"): $(body_of "$answer")"
wait_for_job restore
[ "$(notes_body)" = "before the backup" ] || fail "the dashboard restore did not bring the row back"
queue_works "after a restore from the dashboard"
[ "$(jobs_of "socket-$internal-db")" = stack-check ] || fail "the scheduled job is not there after the restore: $(jobs_of "socket-$internal-db")"
fetch_file
cmp "$work/file.bin" "$work/back.bin" || fail "the deleted file did not come back unchanged"
[ "$(storage_json GET /iceberg/v1/lake/namespaces | json "d['namespaces']")" = "[['app']]" ] ||
  fail "the analytics bucket is not as it was at the backup"
graphql_answers "after the restore from the dashboard"
tests_kept "$ref" "socket-$internal-db"
# Its files are needed again by the undo
drop_analytics_table
answer=$(studio GET "/api/platform/database/$ref/backups")
[ "$(body_of "$answer" | json "d['socket']['restore']['canUndo']")" = True ] || fail "no way back after the restore: $(body_of "$answer")"
answer=$(studio PUT "/api/platform/database/$ref/backups/restore" '{}')
[ "$(status_of "$answer")" = 202 ] || fail "undo answered $(status_of "$answer"): $(body_of "$answer")"
wait_for_job undo
[ "$(notes_body)" = "after the backup" ] || fail "the undo did not bring back the data from before the restore"
[ "$(analytics_table)" = id ] || fail "the undo did not bring back the analytics table deleted after the restore"
[ "$(storage_json GET /iceberg/v1/lake/namespaces | json "d['namespaces']")" = "[['app'], ['later']]" ] ||
  fail "the undo did not bring back the analytics bucket as it was"
echo "restored with the deleted file back, then undone, analytics tables included"

step "Go back to a chosen second"
answer=$(studio PUT "/api/platform/database/$ref/backups/pitr")
[ "$(status_of "$answer")" = 202 ] || fail "turning on going back to a minute answered $(status_of "$answer"): $(body_of "$answer")"
wait_for_job pitr-on
from=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "d['socket']['pitr']['from'] or ''")
[ -n "$from" ] || fail "no moment to go back to after turning it on"
[ "$(notes_body)" = "after the backup" ] || fail "the project did not come back after its database restarted"
answer=$(sql "update public.notes set body = 'the moment to return to'")
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL answered $(status_of "$answer")"
sleep 2
moment=$(date -u +%Y-%m-%dT%H:%M:%SZ)
sleep 2
answer=$(sql "update public.notes set body = 'a mistake'; create table public.made_by_mistake (id int);")
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL answered $(status_of "$answer")"
drop_analytics_table
answer=$(studio POST "/api/platform/database/$ref/backups/restore" "{\"moment\":\"$moment\",\"confirm\":\"$ref\"}")
[ "$(status_of "$answer")" = 202 ] || fail "going back answered $(status_of "$answer"): $(body_of "$answer")"
wait_for_job restore
[ "$(notes_body)" = "the moment to return to" ] || fail "going back to $moment gave: $(body_of "$answer")"
[ "$(analytics_table)" = id ] || fail "going back did not bring back the analytics table"
answer=$(sql "select to_regclass('public.made_by_mistake') is null as gone, (select count(*) from auth.users) as users")
body_of "$answer" | json "(d[0]['gone'], d[0]['users'])" | grep -qx "(True, 1)" || fail "after going back: $(body_of "$answer")"
[ -z "$(docker ps -aq --filter "name=socket-$ref-db-moment")" ] || fail "the copy that rebuilt the moment was left behind"
answer=$(studio DELETE "/api/platform/database/$ref/backups/pitr" "{\"confirm\":\"$ref\"}")
[ "$(status_of "$answer")" = 200 ] || fail "turning it off answered $(status_of "$answer"): $(body_of "$answer")"
echo "the project went back to $moment: the row of that second is there, the later table is gone"

if [ -n "$pipeline" ]; then
  step "The pipeline sees that its database was restored, and starts over"
  for attempt in $(seq 60); do
    state=$(body_of "$(studio GET "$pipelines")" | json "d[0]['state']")
    [ "$state" = ended ] && break
    [ "$attempt" -lt 60 ] || fail "the pipeline is $state after the restore"
    sleep 2
  done
  [ "$(status_of "$(studio POST "$pipelines/$pipeline/start-over")")" = 200 ] || fail "starting over failed"
  wait_for_note "$(notes_body)"
  echo "it stopped, said so, and copied the restored rows"
fi

step "Turn on the new kinds of bucket for a project of an older version"
# The file was deleted before the moment the project went back to
answer=$(project POST /storage/v1/object/files/folder/file.bin -H 'Content-Type: application/octet-stream' --data-binary "@$work/file.bin")
[ "$(status_of "$answer")" = 200 ] || fail "upload answered $(status_of "$answer"): $(body_of "$answer")"
# Its Storage as releases before these buckets made it: without their settings
docker inspect "socket-$internal-storage" | python3 -c '
import json, sys
old = json.load(sys.stdin)[0]
config, host = old["Config"], old["HostConfig"]
host["Binds"] = [b for b in host["Binds"] if b.split(":")[1] != "/opt/socket"]
print(json.dumps({"Image": config["Image"], "Cmd": ["node", "dist/start/server.js"],
  "Entrypoint": ["docker-entrypoint.sh"], "Healthcheck": config["Healthcheck"], "Labels": config["Labels"],
  "Env": [e for e in config["Env"] if not e.startswith(("VECTOR_", "ICEBERG_", "SOCKET_CATALOG_"))],
  "HostConfig": host,
  "NetworkingConfig": {"EndpointsConfig": {host["NetworkMode"]: {"Aliases": [old["Name"].strip("/")]}}}}))' >"$work/older.json"
docker rm -f "socket-$internal-storage" >/dev/null
curl -sS --fail --noproxy '*' --unix-socket /var/run/docker.sock -H 'Content-Type: application/json' \
  -d @"$work/older.json" "http://docker/containers/create?name=socket-$internal-storage" >/dev/null
docker start "socket-$internal-storage" >/dev/null
for attempt in $(seq 30); do
  answer=$(studio GET "/api/platform/storage/$ref/analytics-buckets")
  [ "$(status_of "$answer")" = 501 ] && break
  [ "$attempt" -lt 30 ] || fail "an older Storage answered $(status_of "$answer"): $(body_of "$answer")"
  sleep 2
done
bucket_types() { body_of "$(studio GET "/api/platform/storage/$ref/bucket-types")" | json "$1"; }
[ "$(bucket_types "d['needed']")" = True ] || fail "the dashboard does not offer the buckets to an older project"
answer=$(studio POST "/api/platform/storage/$ref/bucket-types")
[ "$(status_of "$answer")" = 201 ] || fail "turning them on answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 60); do
  state=$(bucket_types "d['job']['state'] + ' ' + str(d['job'].get('error'))")
  [ "$state" = "done None" ] && break
  case $state in running*) ;; *) fail "turning them on: $state" ;; esac
  [ "$attempt" -lt 60 ] || fail "turning them on did not finish in 3 minutes"
  sleep 3
done
[ "$(bucket_types "d['needed']")" = False ] || fail "the project still counts as an older one"
[ "$(analytics_table)" = id ] || fail "analytics buckets are not on"
[ -n "$(nearest_vectors)" ] || fail "vector buckets are not on"
fetch_file
cmp "$work/file.bin" "$work/back.bin" || fail "the stored file changed"
[ -z "$(docker ps -aq --filter "name=socket-$internal-storage-before")" ] || fail "the old Storage container was left behind"
echo "both kinds of bucket are on, and the stored file and the keys are as they were"

step "Back up and restore the default project"
known=$(body_of "$(studio GET /api/platform/database/default/backups)" | json "' '.join(b['name'] for b in d['socket']['backups'])")
answer=$(studio POST /api/platform/database/default/backups)
[ "$(status_of "$answer")" = 202 ] || fail "backup answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 60); do
  backup=$(body_of "$(studio GET /api/platform/database/default/backups)" |
    KNOWN="$known" json "next((b['name'] for b in d['socket']['backups'] if b['name'] not in os.environ['KNOWN'].split()), '')")
  [ -n "$backup" ] && break
  [ "$attempt" -lt 60 ] || fail "no backup after two minutes"
  sleep 2
done
# A server login that was changed since the backup must open the dashboard after it all the same
answer=$(studio PATCH /api/platform/profile '{"first_name":"Stack","last_name":"Check"}')
[ "$(status_of "$answer")" = 200 ] || fail "the profile answered $(status_of "$answer"): $(body_of "$answer")"
./restore-backup.sh "$backup" --yes
for attempt in $(seq 60); do
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $service" -H "Authorization: Bearer $service" "$base/rest/v1/" || true)
  [ "$code" = 200 ] && break
  [ "$attempt" -lt 60 ] || fail "the default Data API answered $code after the restore"
  sleep 5
done
for attempt in $(seq 40); do # up to a minute until Socket has looked through its records
  studio POST /api/self-hosted/sign-in "$login" >/dev/null || true
  answer=$(studio GET /api/platform/profile || true)
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 40 ] || fail "the server login does not open the dashboard after the restore: $(body_of "$answer")"
  sleep 3
done
for attempt in $(seq 12); do # the schema service starts a little after the Data API
  answer=$(studio GET "/api/platform/projects/$ref/status" || true)
  [ "$(status_of "$answer")" = 200 ] && break
  sleep 5
done
[ "$(status_of "$answer")" = 200 ] || fail "the project is missing after the default restore ($(status_of "$answer"))"
function_answers
tests_kept default default-db
echo "default project restored; the new project is still listed and the server function still answers"

step "Restore the default project from the dashboard, then undo it"
default_sql() { docker exec default-db psql -U supabase_admin -d postgres -qtAc "$1"; }
printf 'the default project' >"$work/small.txt"
curl -sS -o /dev/null -X POST -H "apikey: $service" -H "Authorization: Bearer $service" \
  -H 'Content-Type: application/json' -d '{"id":"stack-check","name":"stack-check","public":true}' "$base/storage/v1/bucket"
curl -sS -o /dev/null -X POST -H "apikey: $service" -H "Authorization: Bearer $service" \
  -H 'Content-Type: text/plain' --data-binary "@$work/small.txt" "$base/storage/v1/object/stack-check/small.txt"
default_sql "create extension if not exists pg_cron" >/dev/null
default_sql "select cron.schedule('default-check', '0 3 * * *', 'select 1');
  create table public.default_check (body text); insert into public.default_check values ('before')" >/dev/null
known=$(body_of "$(studio GET /api/platform/database/default/backups)" | json "' '.join(b['name'] for b in d['socket']['backups'])")
answer=$(studio POST /api/platform/database/default/backups)
[ "$(status_of "$answer")" = 202 ] || fail "backup answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 60); do
  backup=$(body_of "$(studio GET /api/platform/database/default/backups)" |
    KNOWN="$known" json "'' if d['socket']['running'] else next((b['name'] for b in d['socket']['backups'] if b['name'] not in os.environ['KNOWN'].split()), '')")
  [ -n "$backup" ] && break
  [ "$attempt" -lt 60 ] || fail "no backup of the default project after two minutes"
  sleep 2
done
default_sql "update public.default_check set body = 'after'"
answer=$(studio POST /api/platform/database/default/backups/restore "{\"name\":\"$backup\",\"confirm\":\"default\"}")
[ "$(status_of "$answer")" = 202 ] || fail "restore answered $(status_of "$answer"): $(body_of "$answer")"
wait_for_job restore default
[ "$(default_sql 'select body from public.default_check')" = before ] || fail "the restore did not bring the row back"
[ "$(jobs_of default-db)" = default-check ] || fail "the scheduled job is not there after the restore"
for attempt in $(seq 40); do
  got=$(curl -sS "$base/storage/v1/object/public/stack-check/small.txt" || true)
  [ "$got" = "the default project" ] && break
  [ "$attempt" -lt 40 ] || fail "the file of the default project reads '$got' after the restore"
  sleep 3
done
[ "$(notes_body)" = "$(docker exec "socket-$internal-db" psql -U supabase_admin -d postgres -qtAc 'select body from public.notes')" ] ||
  fail "the other project does not answer after the default restore"
answer=$(studio PUT /api/platform/database/default/backups/restore '{}')
[ "$(status_of "$answer")" = 202 ] || fail "undo answered $(status_of "$answer"): $(body_of "$answer")"
wait_for_job undo default
[ "$(default_sql 'select body from public.default_check')" = after ] || fail "the undo did not bring today's data back"
[ "$(notes_body)" != "" ] || fail "the other project does not answer after the undo"
echo "row, scheduled job and file came back; the undo brought today's data back; the other project still answers"

step "A token for the default project still gives nothing of the other one"
SOCKET_JAR=$jar "$(dirname "$0")/other-projects.sh" "$internal"

step "Connection pooler: on from the dashboard, nothing published, the project's own password"
answer=$(studio PATCH "/api/platform/database/$ref/pooling" '{"enabled":true,"settings":{}}')
[ "$(status_of "$answer")" = 200 ] || fail "turning the pooler on answered $(status_of "$answer"): $(body_of "$answer")"
[ "$(body_of "$answer" | json "d['socket']['state']")" = running ] || fail "the pooler is not running: $(body_of "$answer")"
[ "$(body_of "$answer" | json "d['socket']['outside']")" = None ] || fail "outside access is on without being asked for"
pooler="socket-$internal-pooler"
[ -z "$(docker port "$pooler")" ] || fail "the pooler publishes a port: $(docker port "$pooler")"
project_password=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "socket-$internal-db" | sed -n 's/^POSTGRES_PASSWORD=//p')
for port in 6543 5432; do
  got=$(docker exec -e PGPASSWORD="$project_password" "socket-$internal-db" \
    psql "host=$pooler port=$port user=postgres dbname=postgres connect_timeout=10" -qtAc 'select 1')
  [ "$got" = 1 ] || fail "no answer through the pooler on port $port"
done
# Another project's password must not get in
if docker exec -e PGPASSWORD="$(env_value POSTGRES_PASSWORD)" default-db \
  psql "host=$pooler port=6543 user=postgres dbname=postgres connect_timeout=10" -qtAc 'select 1' >/dev/null 2>&1; then
  fail "the project's pooler accepted the default project's password"
fi
answer=$(studio PATCH "/api/platform/database/$ref/pooling" '{"enabled":true,"settings":{"outside":true}}')
[ "$(status_of "$answer")" = 400 ] || fail "outside access with no allowed address answered $(status_of "$answer"), expected 400"
[ -z "$(docker port "$pooler")" ] || fail "a refused change opened a port"
echo "pooled connections in both modes; no port published; outside access needs a list"

step "Branch the project, change the branch, merge it back"
sql "update public.notes set body = 'before the backup' where id = 1" >/dev/null # the steps above changed it
answer=$(studio POST "/api/v1/projects/$ref/branches" '{"branch_name":"check"}')
[ "$(status_of "$answer")" = 201 ] || fail "creating a branch answered $(status_of "$answer"): $(body_of "$answer")"
branch=$(body_of "$answer" | json "d['id']")
branch_ref=$(body_of "$answer" | json "d['project_ref']")
for attempt in $(seq 60); do
  state=$(body_of "$(studio GET "/api/v1/projects/$ref/branches")" |
    BRANCH="$branch" json "next((b['status'] for b in d if b['id'] == os.environ['BRANCH']), '')" || true)
  [ "$state" = MIGRATIONS_PASSED ] && break
  [ "$state" != MIGRATIONS_FAILED ] || fail "the branch could not be made: $(body_of "$(studio GET "/api/v1/projects/$ref/branches")")"
  [ "$attempt" -lt 60 ] || fail "the branch is $state after 5 minutes"
  sleep 5
done
branch_sql() {
  studio POST "/api/platform/pg-meta/$branch_ref/query" \
    "$(python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1]}))' "$1")"
}
# A branch starts with the project's tables and none of its rows or users
answer=$(branch_sql "select (select count(*) from public.notes) as notes, (select count(*) from auth.users) as users")
body_of "$answer" | json "(d[0]['notes'], d[0]['users'])" | grep -qx "(0, 0)" || fail "the branch is not empty: $(body_of "$answer")"
answer=$(branch_sql "alter table public.notes add column checked boolean not null default false; create table public.from_branch (id int primary key);")
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL on the branch answered $(status_of "$answer"): $(body_of "$answer")"
answer=$(studio GET "/api/platform/projects/$ref/branches/$branch/merge")
[ "$(status_of "$answer")" = 200 ] || fail "the merge preview answered $(status_of "$answer"): $(body_of "$answer")"
plan=$(body_of "$answer" | json "d['plan']['hash']")
# The new table, its key and permissions, and the new column: nothing in conflict, and the
# script already ran once against the project and was rolled back
body_of "$answer" | json "(len(d['plan']['steps']) >= 2, len(d['plan']['conflicts']), d['check']['state'])" | grep -qx "(True, 0, 'passed')" ||
  fail "unexpected merge plan: $(body_of "$answer")"
# A plan that is not the one that was looked at is refused
answer=$(studio POST "/api/platform/projects/$ref/branches/$branch/merge" '{"hash":"not-the-plan"}')
[ "$(status_of "$answer")" = 409 ] || fail "a merge with another plan answered $(status_of "$answer")"
answer=$(studio POST "/api/platform/projects/$ref/branches/$branch/merge" "{\"hash\":\"$plan\"}")
[ "$(status_of "$answer")" = 200 ] || fail "the merge answered $(status_of "$answer"): $(body_of "$answer")"
answer=$(sql "select (select body from public.notes where id = 1) as body, (select checked from public.notes where id = 1) as checked, to_regclass('public.from_branch') is not null as made")
body_of "$answer" | json "(d[0]['body'], d[0]['checked'], d[0]['made'])" | grep -qx "('before the backup', False, True)" ||
  fail "after the merge: $(body_of "$answer")"
[ "$(status_of "$(studio DELETE "/api/v1/branches/$branch")")" = 200 ] || fail "deleting the branch failed"
[ -z "$(docker ps -q --filter "name=socket-$branch_ref")" ] || fail "containers of the deleted branch still run"
echo "branch made without rows or users, its changes merged with a backup first, the row kept, branch deleted"

step "Webhooks: made in the dashboard, and only to addresses outside this server's network"
code=$(curl -sS -o /dev/null -w '%{http_code}' "$base/api/platform/projects/$ref/webhooks")
[ "$code" = 401 ] || fail "the webhooks answered $code without the dashboard login"
if [[ ! $(env_value SOCKET_WEBHOOKS_ALLOW_PRIVATE) =~ ^(true|on|1)$ ]]; then
  answer=$(studio POST "/api/platform/projects/$ref/webhooks" '{"name":"check","url":"http://kong:8000/","eventTypes":["project.updated"]}')
  [ "$(status_of "$answer")" = 400 ] || fail "a webhook into this server's own network answered $(status_of "$answer"), expected 400"
fi
answer=$(studio POST "/api/platform/projects/$ref/webhooks" '{"name":"check","url":"https://example.com/hook","eventTypes":["project.transferred"]}')
[ "$(status_of "$answer")" = 201 ] || fail "making a webhook answered $(status_of "$answer"): $(body_of "$answer")"
[[ $(body_of "$answer" | json "d['signingSecret']") == whsec_* ]] || fail "the webhook has no signing secret"
endpoint=$(body_of "$answer" | json "d['endpoint']['id']")
! body_of "$(studio GET "/api/platform/projects/$ref/webhooks")" | grep -q whsec_ || fail "the signing secret can be read again"
echo "a webhook with a secret that is shown once; private addresses refused"

step "Move the project to another organization"
answer=$(studio POST /api/platform/organizations '{"name":"Stack check two"}')
[ "$(status_of "$answer")" = 201 ] || fail "making an organization answered $(status_of "$answer"): $(body_of "$answer")"
second=$(body_of "$answer" | json "d['slug']")
answer=$(studio POST "/api/platform/projects/default/transfer" "{\"target_organization_slug\":\"$second\"}")
[ "$(status_of "$answer")" = 400 ] || fail "moving the default project answered $(status_of "$answer"), expected 400"
for target in "$second" default-org-slug; do
  answer=$(studio POST "/api/platform/projects/$ref/transfer" "{\"target_organization_slug\":\"$target\"}")
  [ "$(status_of "$answer")" = 200 ] || fail "moving the project answered $(status_of "$answer"): $(body_of "$answer")"
  body_of "$(studio GET "/api/platform/organizations/$target/projects")" | json "[p['ref'] for p in d['projects']]" | grep -q "'$ref'" ||
    fail "the project is not listed in $target after the move"
  [ "$(status_of "$(project GET '/rest/v1/notes?select=body')")" = 200 ] || fail "the project's API changed with the move"
done
for attempt in $(seq 20); do # sent in the background
  answer=$(studio GET "/api/platform/projects/$ref/webhooks/$endpoint/deliveries")
  [ "$(body_of "$answer" | json "len([x for x in d['deliveries'] if x['eventType'] == 'project.transferred'])")" = 2 ] && break
  [ "$attempt" -lt 20 ] || fail "the webhook was not told about the moves: $(body_of "$answer")"
  sleep 1
done
[ "$(status_of "$(studio DELETE "/api/platform/projects/$ref/webhooks/$endpoint")")" = 200 ] || fail "deleting the webhook failed"
echo "moved there and back with the same address and keys, and the webhook was told both times"

step "Copy the project into a new one"
answer=$(sql "create extension if not exists pg_cron; select cron.schedule('stack-check', '0 0 1 1 *', 'select 1'); create role stack_check_reader; grant select on public.notes to stack_check_reader; select vault.create_secret('a secret', 'stack-check');")
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL answered $(status_of "$answer"): $(body_of "$answer")"
# The steps above ended with the first file deleted
answer=$(project POST /storage/v1/object/files/to-copy/file.bin -H 'Content-Type: application/octet-stream' --data-binary "@$work/file.bin")
[ "$(status_of "$answer")" = 200 ] || fail "uploading a file to copy answered $(status_of "$answer"): $(body_of "$answer")"
wait_until_idle
backups_before=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "sum(b['kind'] == 'manual' for b in d['socket']['backups'])")
answer=$(studio POST "/api/platform/projects/$ref/copy" '{"name":"Stack check copied"}')
[ "$(status_of "$answer")" = 202 ] || fail "copying answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 100); do
  answer=$(studio GET "/api/platform/projects/$ref/copy")
  state=$(body_of "$answer" | json "d['copy']['state']" || true)
  [ "$state" = done ] && break
  [ "$state" != failed ] && [ "$attempt" -lt 100 ] || fail "the copy is $state: $(body_of "$answer")"
  sleep 3
done
[ "$(body_of "$answer" | json "d['copy']['notes']")" = "[]" ] || fail "something did not come along: $(body_of "$answer")"
copied=$(body_of "$answer" | json "d['copy']['targetId']")
copied_internal=$(body_of "$answer" | json "d['copy']['targetRef']")
copied_key=$(body_of "$(studio GET "/api/platform/projects/$copied/connection")" | json "d['service_role_key']")
[ "$copied_key" != "$key" ] || fail "the copy has the key of the project it was made of"
for attempt in $(seq 40); do # its service starts after the copy is reported ready
  answer=$(curl -sS -H "Authorization: Bearer $copied_key" "$base/projects/$copied/functions/v1/stack-check" || true)
  [ "$(json "(d['project'], d['secret'])" <<<"$answer" 2>/dev/null)" = "('$copied_internal', 'of the project')" ] && break
  [ "$attempt" -lt 40 ] || fail "the function in the copy answered $answer"
  sleep 3
done
answer=$(studio POST "/api/platform/pg-meta/$copied/query" "$(python3 -c 'import json; print(json.dumps({"query": """
  select (select body from public.notes where id = 1) as body, (select count(*) from auth.users) as users,
         (select active from cron.job where jobname = \x27stack-check\x27) as job_runs,
         has_table_privilege(\x27stack_check_reader\x27, \x27public.notes\x27, \x27select\x27) as role_kept,
         (select decrypted_secret from vault.decrypted_secrets where name = \x27stack-check\x27) as secret"""}))')")
body_of "$answer" | json "(d[0]['body'], d[0]['users'], d[0]['job_runs'], d[0]['role_kept'], d[0]['secret'])" |
  grep -qx "('before the backup', 1, False, True, 'a secret')" || fail "in the copy: $(body_of "$answer")"
for attempt in $(seq 20); do
  code=$(curl -sS -H "apikey: $copied_key" -H "Authorization: Bearer $copied_key" -o "$work/back.bin" -w '%{http_code}' \
    "$base/projects/$copied/storage/v1/object/files/to-copy/file.bin" || true)
  [ "$code" = 200 ] && break
  [ "$attempt" -lt 20 ] || fail "reading the stored file from the copy answered $code"
  sleep 3
done
cmp "$work/file.bin" "$work/back.bin" || fail "the stored file differs in the copy"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $key" -H "Authorization: Bearer $key" "$base/projects/$copied/rest/v1/notes")
[ "$code" = 401 ] || [ "$code" = 403 ] || fail "the project's key opened its copy ($code)"
for attempt in $(seq 20); do # removed after the copy is reported ready
  [ "$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "sum(b['kind'] == 'manual' for b in d['socket']['backups'])")" = "$backups_before" ] && break
  [ "$attempt" -lt 20 ] || fail "the backup the copy was made of was left behind"
  sleep 2
done
[ "$(status_of "$(studio DELETE "/api/platform/projects/$copied")")" = 200 ] || fail "deleting the copy failed"
[ -z "$(docker ps -q --filter "name=socket-$copied_internal")" ] || fail "containers of the deleted copy still run"
echo "row, user, file, role, function and Vault secret are in the copy, its scheduled job is off, its keys are its own"

step "A custom domain waits for its DNS record and opens nothing before"
answer=$(studio POST "/api/platform/projects/$ref/custom-domain" '{"hostname":"stack-check.invalid"}')
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "adding a domain answered $(status_of "$answer"): $(body_of "$answer")"
[ "$(body_of "$answer" | json "d['domain']['state']")" = dns ] || fail "a domain without a record is not waiting for one: $(body_of "$answer")"
[ -z "$(docker ps -aq --filter name=default-domains)" ] || fail "something answers for a domain that does not lead here"
answer=$(studio POST "/api/platform/projects/$ref/custom-domain/activate" '{}')
[ "$(status_of "$answer")" = 409 ] || fail "using a domain that does not work answered $(status_of "$answer"), expected 409"
[ "$(status_of "$(studio DELETE "/api/platform/projects/$ref/custom-domain")")" = 200 ] || fail "removing the domain failed"
echo "waits for the record, cannot be used before, and can be taken away"

step "Restore the default project from the dashboard"
known=$(body_of "$(studio GET /api/platform/database/default/backups)" | json "' '.join(b['name'] for b in d['socket']['backups'])")
answer=$(studio POST /api/platform/database/default/backups)
[ "$(status_of "$answer")" = 202 ] || fail "backup answered $(status_of "$answer"): $(body_of "$answer")"
default_job() { # prints the kind and state of the default project's backup job, once it has ended
  body_of "$(studio GET /api/platform/database/default/backups 2>/dev/null || true)" |
    json "'running' if d['socket']['running'] else d['socket']['job']['type'] + ' ' + d['socket']['job']['state'] + ' ' + str(d['socket']['job'].get('error'))" 2>/dev/null || true
}
for attempt in $(seq 60); do
  [ "$(default_job)" = "backup done None" ] && break
  [ "$attempt" -lt 60 ] || fail "the backup of the default project: $(default_job)"
  sleep 2
done
backup=$(body_of "$(studio GET /api/platform/database/default/backups)" |
  KNOWN="$known" json "next(b['name'] for b in d['socket']['backups'] if b['name'] not in os.environ['KNOWN'].split())")
answer=$(studio POST /api/platform/database/default/backups/restore "{\"name\":\"$backup\",\"confirm\":\"default\"}")
[ "$(status_of "$answer")" = 202 ] || fail "restore answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 100); do
  state=$(default_job)
  case "$state" in "restore done None") break ;; "restore failed"*) fail "$state" ;; esac
  [ "$attempt" -lt 100 ] || fail "the restore of the default project: $state"
  sleep 3
done
[ "$(status_of "$(studio GET "/api/platform/projects/$ref")")" = 200 ] || fail "the project is missing after the default restore"
echo "restored, and the other project is still listed"

answer=$(studio GET "/api/platform/projects/$ref/notebooks/$notebook")
[ "$(body_of "$answer" | json "(d['name'], len(d['cells']))")" = "('Check again', 2)" ] || fail "the notebook after the restore: $(body_of "$answer")"
echo "default project restored; the new project is still listed, with its notebook"

step "Pause, resume and delete the project"
[ "$(status_of "$(studio POST "/api/platform/projects/$ref/pause")")" = 200 ] || fail "pause failed"
[ "$(status_of "$(studio POST "/api/platform/projects/$ref/restore")")" = 200 ] || fail "resume failed"
for attempt in $(seq 40); do
  answer=$(project GET '/rest/v1/notes?select=body')
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 40 ] || fail "Data API answered $(status_of "$answer") after resume"
  sleep 3
done
[ "$(docker inspect -f '{{.State.Running}}' "$pooler")" = true ] || fail "the pooler did not come back after resume"
project_function_answers >/dev/null
answer=$(studio PATCH "/api/platform/projects/$ref/services" '{"services":{"functions":false}}')
[[ $(status_of "$answer") == 20? ]] || fail "switching functions off answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 20); do
  [ -z "$(docker ps -q --filter "name=socket-$internal-functions")" ] && break
  [ "$attempt" -lt 20 ] || fail "the functions service still runs after it was switched off"
  sleep 2
done
[ "$(status_of "$(at_functions -H "Authorization: Bearer $key")")" != 200 ] || fail "a function answers after the service was switched off"
[ "$(status_of "$(project GET /socket/v1/admin/functions/stack-check)")" = 200 ] || fail "the function was lost when the service was switched off"
[ "$(status_of "$(studio DELETE "/api/platform/projects/$ref")")" = 200 ] || fail "delete failed"
[ -z "$(docker ps -q --filter "name=socket-$internal")" ] || fail "containers of the deleted project still run"
echo "paused, resumed with its data and functions, functions switched off without losing them, deleted"

step "A project runs on a joined server and is used through the main server"
docker rm -f socket-node >/dev/null 2>&1 || true
docker volume rm socket-node >/dev/null 2>&1 || true
answer=$(studio POST /api/self-hosted/servers "{\"name\":\"Stack check region $(date +%s)\",\"location\":\"Frankfurt, Germany\",\"coordinates\":\"50.11,8.68\",\"hub\":\"http://default-kong:8000\"}")
[ "$(status_of "$answer")" = 201 ] || fail "adding a server answered $(status_of "$answer"): $(body_of "$answer")"
server=$(body_of "$answer" | json "d['server']['id']")
command=$(body_of "$answer" | json "d['command']")
eval "${command/docker run -d/docker run -d --network $network}" >/dev/null
for attempt in $(seq 30); do
  state=$(body_of "$(studio GET /api/self-hosted/servers)" | json "next((s['state'] for s in d['servers'] if s['id'] == '$server'), 'missing')")
  [ "$state" = connected ] && break
  [ "$attempt" -lt 30 ] || { docker logs --tail 20 socket-node; fail "the server is $state after a minute"; }
  sleep 2
done
answer=$(studio POST /api/platform/projects "{\"name\":\"Stack check far\",\"organization_slug\":\"default-org-slug\",\"server_id\":\"$server\"}")
case $(status_of "$answer") in 200 | 201) ;; *) fail "create on the joined server answered $(status_of "$answer"): $(body_of "$answer")" ;; esac
ref=$(body_of "$answer" | json "d['ref']")
internal=$(body_of "$answer" | json "d.get('internal_ref') or d['ref']")
[ "$(body_of "$answer" | json "d['region']")" = "Frankfurt, Germany" ] || fail "the project does not show its server's location"
for attempt in $(seq 60); do
  state=$(body_of "$(studio GET "/api/platform/projects/$ref/status")" | json "d.get('status')" || true)
  [ "$state" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 60 ] || { docker ps -a --filter "name=socket-$internal"; docker logs --tail 20 socket-node; fail "project is $state after 5 minutes"; }
  sleep 5
done
# Its services are on the joined server's own network. On the main server's network
# there is only the stand-in that forwards to them.
networks=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "socket-$internal-db")
[ "$networks" = "socket-projects " ] || fail "the project's database is on: $networks"
[ "$(docker inspect -f '{{.State.Running}}' "socket-$internal-relay")" = true ] || fail "the stand-in does not run"
key=$(body_of "$(studio GET "/api/platform/projects/$ref/connection")" | json "d['service_role_key']")
api=$base/projects/$ref
answer=$(sql "create table public.notes (id int primary key, body text); insert into public.notes values (1, 'far away'); notify pgrst, 'reload schema';")
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 20); do
  answer=$(project GET '/rest/v1/notes?select=body')
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 20 ] || fail "Data API answered $(status_of "$answer"): $(body_of "$answer")"
  sleep 3
done
[ "$(body_of "$answer" | json "d[0]['body']")" = "far away" ] || fail "Data API returned $(body_of "$answer")"
[ "$(docker exec "socket-$internal-db" psql -U postgres -Atc 'select body from notes')" = "far away" ] || fail "the row is not in the joined server's database"
answer=$(project POST /auth/v1/admin/users -H 'Content-Type: application/json' \
  -d '{"email":"someone@example.com","password":"a-long-test-password","email_confirm":true}')
[ "$(status_of "$answer")" = 200 ] || fail "creating a user answered $(status_of "$answer"): $(body_of "$answer")"
head -c 5000000 /dev/urandom >"$work/file.bin"
answer=$(project POST /storage/v1/bucket -H 'Content-Type: application/json' -d '{"id":"files","name":"files","public":false}')
[ "$(status_of "$answer")" = 200 ] || fail "creating a bucket answered $(status_of "$answer"): $(body_of "$answer")"
answer=$(project POST /storage/v1/object/files/folder/file.bin -H 'Content-Type: application/octet-stream' --data-binary "@$work/file.bin")
[ "$(status_of "$answer")" = 200 ] || fail "upload answered $(status_of "$answer"): $(body_of "$answer")"
fetch_file
cmp "$work/file.bin" "$work/back.bin" || fail "the file read back differs from the file uploaded"
start_backup "$ref"
for attempt in $(seq 30); do
  listed=$(body_of "$(studio GET "/api/platform/database/$ref/backups")")
  [ "$(json "bool(d['socket']['backups']) and not d['socket']['running']" <<<"$listed")" = True ] && break
  [ "$attempt" -lt 30 ] || fail "no backup after a minute: $(json "d['socket']['lastError']" <<<"$listed")"
  sleep 2
done
[ "$(json "d['socket']['backups'][0]['sizeBytes'] > 10000" <<<"$listed")" = True ] || fail "the backup is empty"
echo "table, user, 5 MB file and backup work through the link"

step "Read copies, and backups and the pooler of the project on the joined server"
SOCKET_JAR=$jar SOCKET_WORK=$work "$(dirname "$0")/read-copies.sh" "$ref" "$internal" "$server"

step "Newer features with a project on a joined server"
answer=$(studio PATCH "/api/platform/projects/$ref/services" '{"services":{"ai":true}}')
[ "$(status_of "$answer")" = 409 ] || fail "switching on AI for a project on a joined server answered $(status_of "$answer"): $(body_of "$answer")"
[ -z "$(docker ps -aq --filter "name=socket-$internal-ai")" ] || fail "a service of the project was started on this server"
storage_json POST /vector/CreateVectorBucket '{"vectorBucketName":"embeddings"}' >/dev/null
answer=$(project POST /storage/v1/iceberg/bucket -H 'Content-Type: application/json' -d '{"name":"lake"}')
[ "$(status_of "$answer")" -ge 400 ] || fail "an analytics bucket was made on a joined server"
versions=/api/platform/storage/$ref/buckets/files
answer=$(studio PATCH "$versions/versions" '{"on":true}')
[ "$(status_of "$answer")" = 200 ] || fail "keeping old versions answered $(status_of "$answer"): $(body_of "$answer")"
# What locks a secret is on the joined server, and has to come along
answer=$(sql "select vault.create_secret('kept far away', 'stack-check')")
case $(status_of "$answer") in 200 | 201) ;; *) fail "a Vault secret answered $(status_of "$answer"): $(body_of "$answer")" ;; esac
wait_until_idle
answer=$(studio POST "/api/platform/projects/$ref/copy" '{"name":"Stack check brought here"}')
[ "$(status_of "$answer")" = 202 ] || fail "copying answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 100); do
  answer=$(studio GET "/api/platform/projects/$ref/copy")
  state=$(body_of "$answer" | json "d['copy']['state']" || true)
  [ "$state" = done ] && break
  [ "$state" != failed ] && [ "$attempt" -lt 100 ] || fail "the copy is $state: $(body_of "$answer")"
  sleep 3
done
copied=$(body_of "$answer" | json "d['copy']['targetId']")
copied_internal=$(body_of "$answer" | json "d['copy']['targetRef']")
copied_key=$(body_of "$(studio GET "/api/platform/projects/$copied/connection")" | json "d['service_role_key']")
[ -z "$(docker ps -q --filter "name=socket-$copied_internal-relay")" ] || fail "the copy was not made on the main server"
for attempt in $(seq 20); do
  code=$(curl -sS -H "apikey: $copied_key" -H "Authorization: Bearer $copied_key" -o "$work/back.bin" -w '%{http_code}' \
    "$base/projects/$copied/storage/v1/object/files/folder/file.bin" || true)
  [ "$code" = 200 ] && break
  [ "$attempt" -lt 20 ] || fail "reading the stored file from the copy answered $code"
  sleep 3
done
cmp "$work/file.bin" "$work/back.bin" || fail "the stored file differs in the copy"
[ "$(docker exec "socket-$copied_internal-db" psql -U postgres -Atc 'select body from notes where id = 1')" = "far away" ] || fail "the row is not in the copy"
secret=$(docker exec "socket-$copied_internal-db" psql -U supabase_admin -d postgres -Atc "select decrypted_secret from vault.decrypted_secrets where name = 'stack-check'" 2>&1 || true)
[ "$secret" = "kept far away" ] || fail "the Vault secret in the copy reads: $secret"
# Emails and sign-ins of the project give out its own address, on whichever server it runs
given=$(docker exec "socket-$internal-auth" sh -c 'cat /etc/auth-config/projects/*/*.env')
grep -q "^API_EXTERNAL_URL=.*/projects/$internal\"$" <<<"$given" ||
  fail "the Auth service of the joined server did not get the project's address"
[ "$(status_of "$(studio DELETE "/api/platform/projects/$copied")")" = 200 ] || fail "deleting the copy failed"
echo "vector buckets, old versions and a copy on the main server work; what needs the main server says so"

step "Its signing secret stays as it is: replacing one is not there yet for a joined server"
answer=$(studio GET "/api/platform/projects/$ref/signing-keys")
[ "$(status_of "$answer")" = 200 ] || fail "the signing keys answered $(status_of "$answer")"
body_of "$answer" | python3 -c '
import json, sys
seen = json.load(sys.stdin)
sys.exit(not (seen["available"] is False and "joined server" in seen["reason"] and seen["step"] == "first"))' ||
  fail "the page of the signing keys does not say that a joined server has to wait"
answer=$(studio POST "/api/platform/projects/$ref/signing-keys" '{"action":"prepare"}')
[ "$(status_of "$answer")" = 409 ] || fail "replacing the secret answered $(status_of "$answer")"
[ "$(body_of "$(studio GET "/api/platform/projects/$ref/connection")" | json "d['service_role_key']")" = "$key" ] ||
  fail "the project has another key after a refused replacement"
answer=$(project GET '/rest/v1/notes?select=body')
[ "$(status_of "$answer")" = 200 ] || fail "the Data API answered $(status_of "$answer") after a refused replacement"
echo "it says why, and the project keeps its keys"

step "The joined server is kept for its project, which pauses, resumes and is deleted there"
answer=$(studio DELETE "/api/self-hosted/servers/$server")
[ "$(status_of "$answer")" = 409 ] || fail "removing a server that runs a project answered $(status_of "$answer")"
[ "$(status_of "$(studio POST "/api/platform/projects/$ref/pause")")" = 200 ] || fail "pause failed"
[ -z "$(docker ps -q --filter "name=socket-$internal-db")" ] || fail "the paused project's database still runs"
[ "$(status_of "$(studio POST "/api/platform/projects/$ref/restore")")" = 200 ] || fail "resume failed"
for attempt in $(seq 40); do
  answer=$(project GET '/rest/v1/notes?select=body')
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 40 ] || fail "Data API answered $(status_of "$answer") after resume"
  sleep 3
done
# Its pooler runs on the main server, and has to go with it
answer=$(studio PATCH "/api/platform/database/$ref/pooling" '{"enabled":true,"settings":{}}')
[ "$(status_of "$answer")" = 200 ] || fail "turning the pooler on answered $(status_of "$answer"): $(body_of "$answer")"
[ "$(status_of "$(studio DELETE "/api/platform/projects/$ref")")" = 200 ] || fail "delete failed"
[ -z "$(docker ps -q --filter "name=socket-$internal")" ] || fail "containers of the deleted project still run"
copy=$(cat "$work/copy-left")
for attempt in $(seq 40); do
  [ -z "$(docker ps -aq --filter "name=socket-$copy")$(docker volume ls -q --filter "name=socket-$copy")" ] && break
  [ "$attempt" -lt 40 ] || fail "the read copy of the deleted project is still there"
  sleep 3
done
# Its data is kept for 7 days, so the server is kept too
answer=$(studio DELETE "/api/self-hosted/servers/$server")
[ "$(status_of "$answer")" = 409 ] || fail "removing a server that holds a deleted project's data answered $(status_of "$answer")"
echo "the server is kept while it runs or holds a project; paused, resumed, deleted"

printf '\nAll checks passed on %s.\n' "$(uname -m)"
