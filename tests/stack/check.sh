#!/usr/bin/env bash
# Runs a started Socket stack through what a client does on day one, on whatever
# processor this machine has: sign in, create a project, store a file, back up, restore.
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

step "The default project's API answers with its key"
anon=$(env_value ANON_KEY)
for path in /rest/v1/ /auth/v1/settings /storage/v1/bucket; do
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $anon" -H "Authorization: Bearer $anon" "$base$path")
  [ "$code" = 200 ] || fail "$path answered $code"
  echo "$path 200"
done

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

step "Create a project with a stack of its own"
answer=$(studio POST /api/platform/projects '{"name":"Stack check","organization_slug":"default-org-slug"}')
case $(status_of "$answer") in 200 | 201) ;; *) fail "create answered $(status_of "$answer"): $(body_of "$answer")" ;; esac
ref=$(body_of "$answer" | json "d['ref']")
[[ $ref =~ ^[a-z]{20}$ ]] || fail "unexpected project ID: $ref"
for attempt in $(seq 60); do
  state=$(body_of "$(studio GET "/api/platform/projects/$ref/status")" | json "d.get('status')" || true)
  [ "$state" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 60 ] || { docker ps -a --filter "name=socket-$ref"; fail "project is $state after 5 minutes"; }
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

step "Upload a file and read it back"
head -c 300000 /dev/urandom >"$work/file.bin"
answer=$(project POST /storage/v1/bucket -H 'Content-Type: application/json' -d '{"id":"files","name":"files","public":false}')
[ "$(status_of "$answer")" = 200 ] || fail "creating a bucket answered $(status_of "$answer"): $(body_of "$answer")"
answer=$(project POST /storage/v1/object/files/folder/file.bin -H 'Content-Type: application/octet-stream' --data-binary "@$work/file.bin")
[ "$(status_of "$answer")" = 200 ] || fail "upload answered $(status_of "$answer"): $(body_of "$answer")"
fetch_file
cmp "$work/file.bin" "$work/back.bin" || fail "the file read back differs from the file uploaded"
echo "300 KB uploaded and read back unchanged"

step "Back up the project"
answer=$(studio POST "/api/platform/database/$ref/backups")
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
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL answered $(status_of "$answer")"
./restore-backup.sh --project "$ref" "$backup" --yes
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
echo "row, table list and user are as they were at the backup; the stored file is still there"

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
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $anon" -H "Authorization: Bearer $anon" "$base/rest/v1/" || true)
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
echo "default project restored; the new project is still listed"

step "Pause, resume and delete the project"
[ "$(status_of "$(studio POST "/api/platform/projects/$ref/pause")")" = 200 ] || fail "pause failed"
[ "$(status_of "$(studio POST "/api/platform/projects/$ref/restore")")" = 200 ] || fail "resume failed"
for attempt in $(seq 40); do
  answer=$(project GET '/rest/v1/notes?select=body')
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 40 ] || fail "Data API answered $(status_of "$answer") after resume"
  sleep 3
done
[ "$(status_of "$(studio DELETE "/api/platform/projects/$ref")")" = 200 ] || fail "delete failed"
[ -z "$(docker ps -q --filter "name=socket-$ref")" ] || fail "containers of the deleted project still run"
echo "paused, resumed with its data, deleted"

printf '\nAll checks passed on %s.\n' "$(uname -m)"
