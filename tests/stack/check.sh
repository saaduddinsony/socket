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
start_backup "$ref"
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
# The restore restarts the services Studio reads through; give them a moment to answer
for attempt in $(seq 12); do
  answer=$(studio GET "/api/platform/projects/$ref/status")
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 12 ] || fail "the project is missing after the default restore ($(status_of "$answer"))"
  sleep 5
done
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
[ "$(body_of "$answer" | json "d['region']")" = "Frankfurt, Germany" ] || fail "the project does not show its server's location"
for attempt in $(seq 60); do
  state=$(body_of "$(studio GET "/api/platform/projects/$ref/status")" | json "d.get('status')" || true)
  [ "$state" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 60 ] || { docker ps -a --filter "name=socket-$ref"; docker logs --tail 20 socket-node; fail "project is $state after 5 minutes"; }
  sleep 5
done
# Its services are on the joined server's own network. On the main server's network
# there is only the stand-in that forwards to them.
networks=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "socket-$ref-db")
[ "$networks" = "socket-projects " ] || fail "the project's database is on: $networks"
[ "$(docker inspect -f '{{.State.Running}}' "socket-$ref-relay")" = true ] || fail "the stand-in does not run"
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
[ "$(docker exec "socket-$ref-db" psql -U postgres -Atc 'select body from notes')" = "far away" ] || fail "the row is not in the joined server's database"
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
answer=$(studio DELETE "/api/self-hosted/servers/$server")
[ "$(status_of "$answer")" = 409 ] || fail "removing a server that runs a project answered $(status_of "$answer")"
[ "$(status_of "$(studio POST "/api/platform/projects/$ref/pause")")" = 200 ] || fail "pause failed"
[ -z "$(docker ps -q --filter "name=socket-$ref-db")" ] || fail "the paused project's database still runs"
[ "$(status_of "$(studio POST "/api/platform/projects/$ref/restore")")" = 200 ] || fail "resume failed"
for attempt in $(seq 40); do
  answer=$(project GET '/rest/v1/notes?select=body')
  [ "$(status_of "$answer")" = 200 ] && break
  [ "$attempt" -lt 40 ] || fail "Data API answered $(status_of "$answer") after resume"
  sleep 3
done
[ "$(status_of "$(studio DELETE "/api/platform/projects/$ref")")" = 200 ] || fail "delete failed"
[ -z "$(docker ps -q --filter "name=socket-$ref")" ] || fail "containers of the deleted project still run"
# Its data is kept for 7 days, so the server is kept too
answer=$(studio DELETE "/api/self-hosted/servers/$server")
[ "$(status_of "$answer")" = 409 ] || fail "removing a server that holds a deleted project's data answered $(status_of "$answer")"
echo "the server is kept while it runs or holds a project; paused, resumed, deleted"

printf '\nAll checks passed on %s.\n' "$(uname -m)"
