#!/usr/bin/env bash
# Runs a started Socket stack through what a client does on day one, on whatever
# processor this machine has: sign in, create a project, store a file, back up, restore, undo.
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
answer=$(studio GET /api/platform/projects)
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
echo "/v1 and /mcp: token let in, service key and no key refused on /v1, writes refused, deleted token refused"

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
echo "a new key works, a made-up key is refused, a deleted key stops, the first key still works"

step "Upload a file and read it back"
head -c 300000 /dev/urandom >"$work/file.bin"
answer=$(project POST /storage/v1/bucket -H 'Content-Type: application/json' -d '{"id":"files","name":"files","public":false}')
[ "$(status_of "$answer")" = 200 ] || fail "creating a bucket answered $(status_of "$answer"): $(body_of "$answer")"
answer=$(project POST /storage/v1/object/files/folder/file.bin -H 'Content-Type: application/octet-stream' --data-binary "@$work/file.bin")
[ "$(status_of "$answer")" = 200 ] || fail "upload answered $(status_of "$answer"): $(body_of "$answer")"
fetch_file
cmp "$work/file.bin" "$work/back.bin" || fail "the file read back differs from the file uploaded"
echo "300 KB uploaded and read back unchanged"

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
opened=$(body_of "$(studio GET "/api/platform/projects/$ref/connection")" | json "d['service_role_key']")
[ "$opened" = "$key" ] || fail "the project's key could not be opened with it"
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
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL answered $(status_of "$answer"): $(body_of "$answer")"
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
graphql_answers "after the restore"
tests_kept() { SOCKET_JAR=$jar tests/stack/owner-sql.sh "$@" kept; }
tests_kept "$ref" "socket-$internal-db"
echo "row, table list and user are as they were at the backup; the stored file is still there"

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
# The backup above may still be copying off the server
wait_until_idle
answer=$(studio POST "/api/platform/database/$ref/backups/restore" "{\"name\":\"$backup\",\"confirm\":\"wrong\"}")
[ "$(status_of "$answer")" = 400 ] || fail "a restore without the right confirmation answered $(status_of "$answer")"
answer=$(studio POST "/api/platform/database/$ref/backups/restore" "{\"name\":\"$backup\",\"confirm\":\"$ref\"}")
[ "$(status_of "$answer")" = 202 ] || fail "restore answered $(status_of "$answer"): $(body_of "$answer")"
wait_for_job restore
[ "$(notes_body)" = "before the backup" ] || fail "the dashboard restore did not bring the row back"
[ "$(jobs_of "socket-$internal-db")" = stack-check ] || fail "the scheduled job is not there after the restore: $(jobs_of "socket-$internal-db")"
fetch_file
cmp "$work/file.bin" "$work/back.bin" || fail "the deleted file did not come back unchanged"
graphql_answers "after the restore from the dashboard"
tests_kept "$ref" "socket-$internal-db"
answer=$(studio GET "/api/platform/database/$ref/backups")
[ "$(body_of "$answer" | json "d['socket']['restore']['canUndo']")" = True ] || fail "no way back after the restore: $(body_of "$answer")"
answer=$(studio PUT "/api/platform/database/$ref/backups/restore" '{}')
[ "$(status_of "$answer")" = 202 ] || fail "undo answered $(status_of "$answer"): $(body_of "$answer")"
wait_for_job undo
[ "$(notes_body)" = "after the backup" ] || fail "the undo did not bring back the data from before the restore"
echo "restored with the deleted file back, then undone"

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
answer=$(studio POST "/api/platform/database/$ref/backups/restore" "{\"moment\":\"$moment\",\"confirm\":\"$ref\"}")
[ "$(status_of "$answer")" = 202 ] || fail "going back answered $(status_of "$answer"): $(body_of "$answer")"
wait_for_job restore
[ "$(notes_body)" = "the moment to return to" ] || fail "going back to $moment gave: $(body_of "$answer")"
answer=$(sql "select to_regclass('public.made_by_mistake') is null as gone, (select count(*) from auth.users) as users")
body_of "$answer" | json "(d[0]['gone'], d[0]['users'])" | grep -qx "(True, 1)" || fail "after going back: $(body_of "$answer")"
[ -z "$(docker ps -aq --filter "name=socket-$ref-db-moment")" ] || fail "the copy that rebuilt the moment was left behind"
answer=$(studio DELETE "/api/platform/database/$ref/backups/pitr" "{\"confirm\":\"$ref\"}")
[ "$(status_of "$answer")" = 200 ] || fail "turning it off answered $(status_of "$answer"): $(body_of "$answer")"
echo "the project went back to $moment: the row of that second is there, the later table is gone"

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
./restore-backup.sh "$backup" --yes
for attempt in $(seq 60); do
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $service" -H "Authorization: Bearer $service" "$base/rest/v1/" || true)
  [ "$code" = 200 ] && break
  [ "$attempt" -lt 60 ] || fail "the default Data API answered $code after the restore"
  sleep 5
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
[ "$(status_of "$(studio DELETE "/api/platform/projects/$ref")")" = 200 ] || fail "delete failed"
[ -z "$(docker ps -q --filter "name=socket-$internal")" ] || fail "containers of the deleted project still run"
echo "paused, resumed with its data, deleted"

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
