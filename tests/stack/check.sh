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
echo "table, user and key separation work"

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
kept=$(body_of "$(studio GET "$versions/versions")" | json "(d['status'], d['oldVersions']['count'])")
[ "$kept" = "('ENABLED', 2)" ] || fail "old versions after the restore: $kept"
echo "row, table list and user are as they were at the backup; the stored file and its old versions are still there"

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
[ -z "$(docker ps -q --filter "name=socket-$internal")" ] || fail "containers of the deleted project still run"
echo "paused, resumed with its data, deleted"

printf '\nAll checks passed on %s.\n' "$(uname -m)"
