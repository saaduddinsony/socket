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

step "Restore the same backup from the dashboard, then undo it"
wait_for_job() { # restore, undo or pitr-on
  local attempt state
  for attempt in $(seq 100); do
    state=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" |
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
[ "$(status_of "$answer")" = 200 ] || [ "$(status_of "$answer")" = 201 ] || fail "SQL answered $(status_of "$answer")"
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
fetch_file
cmp "$work/file.bin" "$work/back.bin" || fail "the deleted file did not come back unchanged"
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
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $anon" -H "Authorization: Bearer $anon" "$base/rest/v1/" || true)
  [ "$code" = 200 ] && break
  [ "$attempt" -lt 60 ] || fail "the default Data API answered $code after the restore"
  sleep 5
done
answer=$(studio GET "/api/platform/projects/$ref/status")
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
