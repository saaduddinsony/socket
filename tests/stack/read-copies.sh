#!/usr/bin/env bash
# Read copies of a database, and backups and the pooler of a project on a joined server.
# Called by check.sh while a joined server runs a project:
#
#   SOCKET_STACK_CHECK=throwaway SOCKET_JAR=<cookies> tests/stack/read-copies.sh \
#     <project ID> <its internal ID> <ID of the joined server>
#
# With SOCKET_COPY_KEEP_MB=64 in .env it also lets a copy fall too far behind.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] || { echo "Set SOCKET_STACK_CHECK=throwaway" >&2; exit 1; }
ref=$1 internal=$2 server=$3
base=${SOCKET_URL:-http://localhost:8000}
env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
fail() { echo "FAILED: $*" >&2; exit 1; }
studio() {
  curl -sS -m 150 -b "$SOCKET_JAR" -c "$SOCKET_JAR" -X "$1" -w '\n%{http_code}' \
    ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }
code_of() { curl -sS -m 20 -o /dev/null -w '%{http_code}' "$@" || true; }
psql_in() { docker exec -i "$1" psql -X -U supabase_admin -d postgres -qAt -v ON_ERROR_STOP=1 -c "$2"; }

copy_field() { # project, copy, expression on the copy c
  body_of "$(studio GET "/api/platform/projects/$1/copies")" |
    ID=$2 json "next((($3) for c in d['copies'] if c['id'] == os.environ['ID']), 'gone')"
}
wait_for_state() { # project, copy, state
  local state= attempt
  for attempt in $(seq 60); do
    state=$(copy_field "$1" "$2" "c['state']" || true)
    [ "$state" = "$3" ] && return 0
    sleep 3
  done
  docker logs --tail 20 "socket-$2-db" 2>&1 || true
  fail "copy $2 is $state after 3 minutes, not $3: $(copy_field "$1" "$2" "c['problem']")"
}
new_copy() { # project, server. Sets $copy
  local answer
  answer=$(studio POST "/api/platform/projects/$1/copies" "{\"server\":\"$2\"}")
  [ "$(status_of "$answer")" = 201 ] || fail "making a copy answered $(status_of "$answer"): $(body_of "$answer")"
  copy=$(body_of "$answer" | json "d['id']")
  wait_for_state "$1" "$copy" following
}
rows_of() { # copy, key: the notes a copy answers with
  curl -sS -m 20 "$base/projects/$1/rest/v1/notes?select=body&order=id" -H "apikey: $2" -H "Authorization: Bearer $2"
}
wait_for_row() { # copy, key, text
  local attempt
  for attempt in $(seq 20); do
    [[ $(rows_of "$1" "$2" || true) == *"$3"* ]] && return 0
    sleep 2
  done
  fail "the copy does not have the row '$3': $(rows_of "$1" "$2")"
}
slots_of() { psql_in "$1" "select count(*) from pg_replication_slots where slot_name like 'socket\_copy\_%'"; }

service=$(env_value SERVICE_ROLE_KEY)
key=$(body_of "$(studio GET "/api/platform/projects/$ref/connection")" | json "d['service_role_key']")
source="socket-$internal-db"

echo "-- a copy of the default project, on the same server"
psql_in default-db "create table if not exists public.notes (id int primary key, body text);
  alter table public.notes owner to postgres; grant select on public.notes to service_role;
  insert into public.notes values (1, 'first') on conflict do nothing"
new_copy default main; own=$copy
wait_for_row "$own" "$service" first
psql_in default-db "insert into public.notes values (2, 'written later') on conflict do nothing"
wait_for_row "$own" "$service" "written later"
api=$base/projects/$own
code=$(code_of "$api/rest/v1/notes"); [ "$code" = 401 ] || fail "the copy answered $code without a key"
code=$(code_of "$api/rest/v1/notes" -H "apikey: $key"); [ "$code" = 401 ] || [ "$code" = 403 ] || fail "another project's key opened the copy ($code)"
# The gateway's processes learn of a new address one after the other, within half a second or so
for attempt in $(seq 10); do
  code=$(code_of -X POST "$api/rest/v1/notes" -H "apikey: $service" -H "Authorization: Bearer $service" -H 'Content-Type: application/json' -d '{"id":9}')
  [ "$code" = 401 ] || break
  sleep 1
done
[ "$code" = 405 ] || fail "writing to a copy answered $code"
for path in /auth/v1/settings /storage/v1/bucket; do
  code=$(code_of "$api$path" -H "apikey: $service" -H "Authorization: Bearer $service")
  [ "$code" = 401 ] || [ "$code" = 404 ] || fail "$path answered $code on a copy"
done
[ "$(docker inspect -f '{{range $p, $b := .HostConfig.PortBindings}}{{$p}} {{end}}' "socket-$own-db")" = "" ] || fail "the copy's database publishes a port"
echo "reads, follows, and takes neither writes nor other keys"

echo "-- the login of copies is out of reach for a project's own SQL"
for statement in "alter role supabase_replication_admin password 'mine'" "grant supabase_replication_admin to postgres"; do
  ! docker exec default-db psql -X -U postgres -d postgres -qc "$statement" >/dev/null 2>&1 || fail "the owner of a project could: $statement"
done
# From a container on the same network, with the right password
got=$(docker exec -e PGPASSWORD="$(env_value POSTGRES_PASSWORD)" "socket-$own-db" \
  pg_basebackup -h db -U postgres -D /tmp/stolen -X none 2>&1 || true)
[[ $got == *"no pg_hba.conf entry"* ]] || fail "the owner of a project asked for the whole database: $got"
echo "refused"

echo "-- copies of a project on a joined server: here, and next to it"
new_copy "$ref" main; here=$copy
new_copy "$ref" "$server"; there=$copy
wait_for_row "$here" "$key" "far away"; wait_for_row "$there" "$key" "far away"
[ "$(docker inspect -f '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}' "socket-$there-db")" = "socket-projects " ] ||
  fail "the copy is not on the joined server's network"
[ "$(slots_of "$source")" = 2 ] || fail "$(slots_of "$source") places are kept for 2 copies"
answer=$(studio POST /api/platform/projects/default/copies "{\"server\":\"$server\"}")
[ "$(status_of "$answer")" = 409 ] || fail "a copy of Socket's own records on a joined server answered $(status_of "$answer")"
echo "both follow, and the first project stays on the main server"

if [ "$(env_value SOCKET_COPY_KEEP_MB)" = 64 ]; then
  echo "-- a copy that stopped is given up before it fills the main database's disk"
  docker pause "socket-$here-db" >/dev/null
  # Several times the limit. What is kept is measured in the end, not the time it took
  for _ in 1 2 3 4; do
    psql_in "$source" "select count(pg_logical_emit_message(false, 'fill', repeat('x', 1000000))) from generate_series(1, 60)" >/dev/null
    psql_in "$source" "select pg_switch_wal()" >/dev/null
    psql_in "$source" "checkpoint"
  done
  kept=
  for attempt in $(seq 60); do
    kept=$(psql_in "$source" "select coalesce(max(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)), 0)::bigint / 1048576 from pg_replication_slots where slot_name = 'socket_copy_$here' and wal_status <> 'lost'")
    [ "$kept" -lt 130 ] && break
    sleep 3
  done
  [ "$kept" -lt 130 ] || fail "$kept MB are kept for a copy that stopped"
  psql_in "$source" "insert into public.notes values (3, 'while a copy was gone')"
  wait_for_row "$there" "$key" "while a copy was gone"
  docker unpause "socket-$here-db" >/dev/null 2>&1 || true
  # Socket makes it anew by itself; the button does the same at once
  if [ "$(copy_field "$ref" "$here" "c['state']")" = lost ]; then
    [ "$(status_of "$(studio POST "/api/platform/projects/$ref/copies/$here")")" = 200 ] || fail "copying again failed"
  fi
  wait_for_state "$ref" "$here" following
  wait_for_row "$here" "$key" "while a copy was gone"
  echo "given up at the limit, the database and the other copy went on, and it was made anew"
fi

echo "-- what a project on a joined server has, and what it says it has not"
storage() { # method, path, json: with the project's own key
  curl -sS -m 30 -X "$1" "$base/projects/$ref/storage/v1$2" -H "apikey: $key" -H "Authorization: Bearer $key" -H 'Content-Type: application/json' -d "$3"
}
storage POST /vector/CreateVectorBucket '{"vectorBucketName":"far-away"}' >/dev/null
storage POST /vector/CreateIndex '{"vectorBucketName":"far-away","indexName":"docs","dataType":"float32","dimension":3,"distanceMetric":"cosine"}' >/dev/null
storage POST /vector/PutVectors '{"vectorBucketName":"far-away","indexName":"docs","vectors":[{"key":"near","data":{"float32":[1,0,0]}},{"key":"far","data":{"float32":[0,1,0]}}]}' >/dev/null
found=$(storage POST /vector/QueryVectors '{"vectorBucketName":"far-away","indexName":"docs","queryVector":{"float32":[1,0.1,0]},"topK":1}')
[[ $found == *'"near"'* && $found != *'"far"'* ]] || fail "a vector bucket on a joined server answered: $found"
answer=$(studio GET "/api/platform/projects/$ref/services")
[ "$(body_of "$answer" | json "(d['onJoinedServer'], any(s['available'] or s['enabled'] for s in d['services']), d['outdated'])")" = "(True, False, [])" ] ||
  fail "the services answered $(body_of "$answer")"
answer=$(studio PATCH "/api/platform/projects/$ref/services" '{"services":{"realtime":true}}')
[[ $(status_of "$answer") = 409 && $(body_of "$answer") == *"another server"* ]] || fail "switching Realtime on answered $(status_of "$answer"): $(body_of "$answer")"
echo "vectors found; Realtime and the other services are refused with the reason"

echo "-- the backup of that project, with its file, becomes a new project here"
versions=/api/platform/storage/$ref/buckets/files
[ "$(status_of "$(studio PATCH "$versions/versions" '{"on":true}')")" = 200 ] || fail "turning on old versions failed"
curl -sS -f -o /dev/null -X PUT "$base/projects/$ref/storage/v1/object/files/folder/file.bin" -H "apikey: $key" -H "Authorization: Bearer $key" \
  -H 'Content-Type: application/octet-stream' --data-binary 'replaced' || fail "replacing the file failed"
before=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "d['socket']['backups'][0]['name']")
for attempt in $(seq 30); do
  answer=$(studio POST "/api/platform/database/$ref/backups")
  [ "$(status_of "$answer")" = 409 ] || break
  sleep 2
done
case $(status_of "$answer") in 2*) ;; *) fail "starting a backup answered $(status_of "$answer"): $(body_of "$answer")" ;; esac
for attempt in $(seq 40); do
  listed=$(body_of "$(studio GET "/api/platform/database/$ref/backups")")
  [ "$(json "d['socket']['backups'][0]['name'] != '$before' and not d['socket']['running']" <<<"$listed")" = True ] && break
  [ "$attempt" -lt 40 ] || fail "no second backup: $(json "d['socket']['lastError']" <<<"$listed")"
  sleep 3
done
name=$(json "d['socket']['backups'][0]['name']" <<<"$listed")
answer=$(studio POST "/api/platform/database/$ref/backups/restore" "{\"name\":\"$name\",\"confirm\":\"$ref\"}")
case $(status_of "$answer") in 4*) ;; *) fail "restoring in place on a joined server answered $(status_of "$answer")" ;; esac
answer=$(studio POST "/api/platform/database/$ref/backups/restore" "{\"name\":\"$name\",\"target\":\"new-project\",\"projectName\":\"Stack check back home\"}")
[ "$(status_of "$answer")" = 202 ] || fail "restoring into a new project answered $(status_of "$answer"): $(body_of "$answer")"
for attempt in $(seq 100); do
  state=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "(lambda n: n['state'] + ' ' + str(n.get('error')))(d['socket']['newProject'] or {'state': 'none'})")
  [ "$state" = "done None" ] && break
  [[ $state != failed* ]] && [ "$attempt" -lt 100 ] || fail "the restore into a new project: $state"
  sleep 3
done
home=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "d['socket']['newProject']['ref']")
home_key=$(body_of "$(studio GET "/api/platform/projects/$home/connection")" | json "d['service_role_key']")
for attempt in $(seq 40); do
  code=$(curl -sS -o "$SOCKET_WORK/home.bin" -w '%{http_code}' "$base/projects/$home/storage/v1/object/files/folder/file.bin" -H "apikey: $home_key" -H "Authorization: Bearer $home_key" || true)
  [ "$code" = 200 ] && [[ $(rows_of "$home" "$home_key") == *"far away"* ]] && break
  [ "$attempt" -lt 40 ] || fail "the file or the row did not come along (file: $code)"
  sleep 3
done
[ "$(cat "$SOCKET_WORK/home.bin")" = replaced ] || fail "the file differs after the restore"
versions=/api/platform/storage/$home/buckets/files/objects/versions
old=$(body_of "$(studio GET "$versions?path=folder/file.bin")" | json "next(v['versionId'] for v in d['versions'] if not v['current'])")
code=$(curl -sS -b "$SOCKET_JAR" -o "$SOCKET_WORK/old.bin" -w '%{http_code}' "$base$versions/download?path=folder/file.bin&versionId=$old")
[ "$code" = 200 ] && cmp "$SOCKET_WORK/old.bin" "$SOCKET_WORK/file.bin" || fail "the old version of the file differs after the restore ($code)"
[ "$(status_of "$(studio DELETE "/api/platform/projects/$home")")" = 200 ] || fail "deleting the new project failed"
curl -sS -f -o /dev/null -X PUT "$base/projects/$ref/storage/v1/object/files/folder/file.bin" -H "apikey: $key" -H "Authorization: Bearer $key" \
  -H 'Content-Type: application/octet-stream' --data-binary "@$SOCKET_WORK/file.bin" || fail "putting the file back failed"
echo "row, file and its old version of 5 MB are the same"

echo "-- the pooler of a project on a joined server"
answer=$(studio PATCH "/api/platform/database/$ref/pooling" '{"enabled":true,"settings":{}}')
[ "$(status_of "$answer")" = 200 ] || fail "turning the pooler on answered $(status_of "$answer"): $(body_of "$answer")"
password=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$source" | sed -n 's/^POSTGRES_PASSWORD=//p')
for attempt in $(seq 10); do
  got=$(docker exec -e PGPASSWORD="$password" default-db psql "host=socket-$internal-pooler port=6543 user=postgres dbname=postgres connect_timeout=10" -qtAc 'select body from notes where id = 1' 2>&1) && break
  sleep 3
done
[ "$got" = "far away" ] || fail "the pooler answered: $got"
[ "$(status_of "$(studio PATCH "/api/platform/database/$ref/pooling" '{"enabled":false,"settings":{}}')")" = 200 ] || fail "turning the pooler off failed"
echo "answers from the joined server's database"

echo "-- the Logs page says what is kept for a project on another server"
listed=$(studio GET "/api/platform/projects/$ref/logs/chart")
[[ $(body_of "$listed" | json "d['status'].get('note')") == *"another server"* ]] || fail "the logs answered: $(body_of "$listed" | cut -c1-300)"
listed=$(studio GET "/api/platform/issues")
[[ $(body_of "$listed") != *"$here"* && $(body_of "$listed") != *"$own"* ]] || fail "a read copy is listed as a project with a problem"

echo "-- a removed copy leaves nothing behind"
for item in "default $own" "$ref $here"; do
  read -r project copy <<<"$item"
  [ "$(status_of "$(studio DELETE "/api/platform/projects/$project/copies/$copy")")" = 200 ] || fail "removing copy $copy failed"
  [ -z "$(docker ps -aq --filter "name=socket-$copy")$(docker volume ls -q --filter "name=socket-$copy")" ] || fail "copy $copy left containers or data"
done
[ "$(slots_of default-db)" = 0 ] || fail "the default database still keeps data for a copy"
[ "$(slots_of "$source")" = 1 ] || fail "the project's database still keeps data for the removed copy"
code=$(code_of "$base/projects/$own/rest/v1/notes" -H "apikey: $service"); [ "$code" != 200 ] || fail "a removed copy still answers"
psql_in default-db "drop table public.notes"
# The copy next to the project stays: check.sh deletes the project, and it has to go with it
echo "$there" >"$SOCKET_WORK/copy-left"
