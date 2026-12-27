#!/usr/bin/env bash
# Moves a project from Postgres 15 to 17 and back while everything that can stand around its
# database is there: its own functions, Realtime and AI service, vectors, a branch, a pipeline
# and a read copy. Also restores a backup from before the move after it.
#
#   tests/stack/postgres-17-around.sh   in the folder with docker-compose.yml and .env, on a
#                                       stack with SOCKET_PIPELINES_PRIVATE_ADDRESSES=on
#
# It is for a throwaway install only. NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
jar=$(mktemp)
work=$(mktemp -d)
trap 'rm -rf "$jar" "$work"' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
studio() {
  curl -sS -m 200 -b "$jar" -c "$jar" -X "$1" -w '\n%{http_code}' \
    ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }
ok() { # what was asked for, answer
  [[ $(status_of "$2") = 2?? ]] || fail "$1 answered $(status_of "$2"): $(body_of "$2" | head -c 800)"
}

login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
[ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ] || fail "sign-in failed"

wait_ready() { # project
  local attempt
  for attempt in $(seq 100); do
    [ "$(body_of "$(studio GET "/api/platform/projects/$1/status")" | json "d.get('status')" 2>/dev/null)" = ACTIVE_HEALTHY ] && return 0
    sleep 3
  done
  docker ps -a --format '{{.Names}} {{.Status}}'
  fail "$1 is not ready after five minutes"
}

step "A project on Postgres 15 with everything around its database"
answer=$(studio POST /api/platform/projects '{"name":"Around check","organization_slug":"default","db_pass":"Throwaway-pass-1","postgres_engine":"15"}')
ok "creating the project" "$answer"
ref=$(body_of "$answer" | json "d['ref']")
internal=$(body_of "$answer" | json "d.get('internal_ref') or d['ref']")
api=$base/projects/$ref
db=socket-$internal-db
wait_ready "$ref"
key=$(body_of "$(studio GET "/api/platform/projects/$ref/connection")" | json "d['service_role_key']")
project() {
  local method=$1 path=$2
  shift 2
  curl -sS -m 60 -X "$method" -H "apikey: $key" -H "Authorization: Bearer $key" -w '\n%{http_code}' "$@" "$api$path"
}
in_db() { docker exec "$db" psql -XqAt -v ON_ERROR_STOP=1 -U "${2:-postgres}" -d postgres -c "$1"; }
major() { in_db "select current_setting('server_version_num')::int / 10000"; }
[ "$(major)" = 15 ] || fail "the project is not on 15"

in_db "create table public.notes (id int primary key, body text);
  insert into public.notes values (1, 'before the move');
  alter publication supabase_realtime add table public.notes; notify pgrst, 'reload schema'"
answer=$(studio PATCH "/api/platform/projects/$ref/services" '{"services":{"functions":true,"realtime":true,"ai":true}}')
ok "switching the services on" "$answer"
wait_ready "$ref"
answer=$(studio POST "/api/platform/functions/$ref/secrets" '{"secrets":[{"name":"AROUND","value":"a secret"}]}')
ok "saving a secret" "$answer"
cat >"$work/function.ts" <<'TS'
Deno.serve(async () => {
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const answer = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/notes?select=body&id=eq.1`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  })
  const [note] = await answer.json()
  return Response.json({ note: note?.body, secret: Deno.env.get('AROUND') })
})
TS
answer=$(project PUT /socket/v1/admin/functions/around -H 'Content-Type: application/json' \
  -d "$(python3 -c 'import json,sys; print(json.dumps({"files": {"index.ts": open(sys.argv[1]).read()}}))' "$work/function.ts")")
ok "saving a function" "$answer"
for request in 'CreateVectorBucket {"vectorBucketName":"embeddings"}' \
  'CreateIndex {"vectorBucketName":"embeddings","indexName":"docs","dataType":"float32","dimension":3,"distanceMetric":"cosine"}' \
  'PutVectors {"vectorBucketName":"embeddings","indexName":"docs","vectors":[{"key":"near","data":{"float32":[1,0,0]}},{"key":"far","data":{"float32":[0,1,0]}}]}'; do
  answer=$(project POST "/storage/v1/vector/${request%% *}" -H 'Content-Type: application/json' -d "${request#* }")
  ok "${request%% *}" "$answer"
done

pipelines=/api/platform/projects/$ref/pipelines
in_default() { body_of "$(studio POST /api/platform/pg-meta/default/query "{\"query\":\"$1\"}")"; }
sent_note() { in_default 'select string_agg(body, chr(44) order by id) as body from pipeline_around.notes' | json "d[0]['body'] if isinstance(d, list) else ''" 2>/dev/null || true; }
wait_for_note() {
  local attempt
  for attempt in $(seq 45); do
    [ "$(sent_note)" = "$1" ] && return 0
    sleep 2
  done
  fail "the pipeline did not bring \"$1\" but \"$(sent_note)\": $(body_of "$(studio GET "$pipelines")")"
}
in_default 'drop schema if exists pipeline_around cascade' >/dev/null
answer=$(studio POST "$pipelines" "$(python3 -c 'import json,sys; print(json.dumps({"kind": "postgres", "name": "Around", "max_wal_mb": 256, "tables": [{"schema": "public", "name": "notes"}], "config": {"host": "default-db", "database": "postgres", "user": "postgres", "password": sys.argv[1], "schema": "pipeline_around", "ssl": "disable"}}))' "$(env_value POSTGRES_PASSWORD)")")
ok "making a pipeline" "$answer"
pipeline=$(body_of "$answer" | json "d['id']")
wait_for_note "before the move"

answer=$(studio POST "/api/v1/projects/$ref/branches" '{"branch_name":"around"}')
ok "making a branch" "$answer"
branch=$(body_of "$answer" | json "d['id']")
branch_ref=$(body_of "$answer" | json "d['project_ref']")
branch_state() { body_of "$(studio GET "/api/v1/projects/$ref/branches")" | BRANCH="$branch" json "next((b['status'] for b in d if b['id'] == os.environ['BRANCH']), 'gone')"; }
for attempt in $(seq 60); do
  state=$(branch_state || true)
  [ "$state" = MIGRATIONS_PASSED ] && break
  [ "$attempt" -lt 60 ] || fail "the branch is $state after 5 minutes"
  sleep 5
done

# Everything a client of the project uses. The answers do not depend on the version.
around() { # the first note
  local answer attempt
  for attempt in $(seq 60); do
    answer=$(project GET /functions/v1/around || true)
    [ "$(status_of "$answer")" = 200 ] && [ "$(body_of "$answer" | json "(d['note'], d['secret'])")" = "('$1', 'a secret')" ] && break
    [ "$attempt" -lt 60 ] || fail "the project's function answered $answer"
    sleep 3
  done
  for attempt in $(seq 40); do
    answer=$(project POST /storage/v1/vector/QueryVectors -H 'Content-Type: application/json' \
      -d '{"vectorBucketName":"embeddings","indexName":"docs","queryVector":{"float32":[0.9,0.1,0]},"topK":2}' || true)
    [ "$(status_of "$answer")" = 200 ] && break
    [ "$attempt" -lt 40 ] || fail "looking for vectors answered $answer"
    sleep 3
  done
  [ "$(body_of "$answer" | json "' '.join(v['key'] for v in d['vectors'])")" = "near far" ] || fail "other vectors: $(body_of "$answer")"
  for attempt in $(seq 60); do
    answer=$(project GET /api/agents || true)
    [ "$(status_of "$answer")" = 200 ] && break
    [ "$attempt" -lt 60 ] || fail "the project's AI service answered $answer"
    sleep 3
  done
  # A message to somebody who is away is kept in the database, for Replay
  answer=$(project POST /realtime/v1/api/broadcast -H 'Content-Type: application/json' \
    -d '{"messages":[{"topic":"around","event":"hello","payload":{"from":"check"},"private":true}]}')
  ok "sending a message through Realtime" "$answer"
  wait_ready "$ref"
  echo "function, secret, vectors, AI service and Realtime work"
}
around "before the move"

postgres() { # method, body. The helper does one thing at a time, so it can ask to come back.
  local answer attempt
  for attempt in $(seq 40); do
    answer=$(studio "${1:-GET}" "/api/platform/projects/$ref/postgres" "${2:-}")
    grep -qE 'Try again in a moment|is already running' <<<"$answer" || break
    sleep 3
  done
  echo "$answer"
}
wait_done() { # version at the end, how the job has to end
  local answer attempt state
  for attempt in $(seq 200); do
    answer=$(postgres 2>/dev/null || true)
    if [ "$(status_of "$answer")" = 200 ] && [ "$(body_of "$answer" | json "d['busy']")" = False ]; then
      state=$(body_of "$answer" | json "(d['job'] or {}).get('state')")
      [ "$state" = "$2" ] || fail "the job ended with $state: $(body_of "$answer" | json "(d['job'] or {}).get('error')")"
      [ "$(major)" = "$1" ] || fail "the database is on $(major), not $1"
      return 0
    fi
    sleep 3
  done
  fail "not finished after ten minutes: $(head -c 600 <<<"$answer")"
}
backup_now() { # sets $backup
  local attempt known
  known=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "' '.join(b['name'] for b in d['socket']['backups'])")
  for attempt in $(seq 30); do
    answer=$(studio POST "/api/platform/database/$ref/backups")
    [ "$(status_of "$answer")" = 409 ] || break
    sleep 2
  done
  ok "starting a backup" "$answer"
  for attempt in $(seq 90); do
    backup=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" |
      KNOWN="$known" json "next((b['name'] for b in d['socket']['backups'] if b['name'] not in os.environ['KNOWN'].split()), '')" 2>/dev/null || true)
    [ -n "$backup" ] && return 0
    sleep 2
  done
  fail "no backup after three minutes"
}

step "A read copy: the move says why it cannot start, and nothing changes"
answer=$(studio POST "/api/platform/projects/$ref/copies" '{"server":"main"}')
ok "making a read copy" "$answer"
copy=$(body_of "$answer" | json "d['id']")
copy_state() { body_of "$(studio GET "/api/platform/projects/$ref/copies")" | ID=$copy json "next((c['state'] for c in d['copies'] if c['id'] == os.environ['ID']), 'gone')"; }
wait_copy() {
  local attempt
  for attempt in $(seq 60); do
    [ "$(copy_state || true)" = following ] && return 0
    sleep 3
  done
  fail "the read copy is $(copy_state) after three minutes"
}
wait_copy
answer=$(postgres POST '{"action":"check"}')
[ "$(body_of "$answer" | json "(d['ok'], any('read copy' in p for p in d['problems']))")" = "(False, True)" ] ||
  fail "the check with a read copy says $(body_of "$answer")"
answer=$(postgres POST "{\"action\":\"move\",\"confirm\":\"$ref\"}")
[[ $(status_of "$answer") = 4?? ]] || fail "a move with a read copy answered $(status_of "$answer")"
grep -q 'read copy' <<<"$answer" || fail "the refusal does not name the read copy: $answer"
[ "$(major)" = 15 ] && [ "$(copy_state)" = following ] || fail "the refused move changed something"
ok "removing the read copy" "$(studio DELETE "/api/platform/projects/$ref/copies/$copy")"
echo "refused with the reason, and the copy still followed"

step "Move to 17 with a branch, a pipeline and every service"
backup_now
before=$backup
answer=$(postgres POST '{"action":"check"}')
[ "$(body_of "$answer" | json "d['ok']")" = True ] || fail "cannot move: $(body_of "$answer")"
grep -q 'pipeline of this project will stop' <<<"$answer" || fail "the check does not name the pipeline: $(body_of "$answer" | json "d['notes']")"
ok "starting the move" "$(postgres POST "{\"action\":\"move\",\"confirm\":\"$ref\"}")"
wait_done 17 done
around "before the move"
answer=$(studio POST "/api/platform/pg-meta/$branch_ref/query" "{\"query\":\"alter table public.notes add column checked boolean not null default false; create table public.from_branch (id int primary key); select current_setting('server_version_num')::int / 10000 as major\"}")
ok "SQL on the branch" "$answer"
answer=$(studio GET "/api/platform/projects/$ref/branches/$branch/merge")
ok "looking at a merge" "$answer"
[ "$(body_of "$answer" | json "(len(d['plan']['conflicts']), d['check']['state'])")" = "(0, 'passed')" ] || fail "the merge is not as it was before the move: $(body_of "$answer" | head -c 1500)"
plan=$(body_of "$answer" | json "d['plan']['hash']")
ok "merging the branch" "$(studio POST "/api/platform/projects/$ref/branches/$branch/merge" "{\"hash\":\"$plan\"}")"
[ "$(in_db "select body || checked || (to_regclass('public.from_branch') is not null) from public.notes where id = 1")" = "before the movefalsetrue" ] || fail "the merge did not arrive"
echo "a branch from before the move was merged after it"
pipeline_state() { body_of "$(studio GET "$pipelines")" | ID=$pipeline python3 -c "import json,os,sys; d=json.load(sys.stdin); d=d.get('pipelines', d) if isinstance(d, dict) else d; p=next(p for p in d if p['id'] == os.environ['ID']); print(p.get('state') or p.get('phase'))"; }
for attempt in $(seq 40); do
  [ "$(pipeline_state || true)" = ended ] && break
  [ "$attempt" -lt 40 ] || fail "the pipeline does not say that it ended: $(body_of "$(studio GET "$pipelines")")"
  sleep 3
done
in_db "insert into public.notes values (2, 'after the move')"
ok "starting the pipeline over" "$(studio POST "$pipelines/$pipeline/start-over")"
wait_for_note "before the move,after the move"
echo "the pipeline said that it stopped, and goes on after starting over"
answer=$(studio POST "/api/platform/projects/$ref/copies" '{"server":"main"}')
ok "making a read copy on 17" "$answer"
copy=$(body_of "$answer" | json "d['id']")
wait_copy
[ "$(docker exec "socket-$copy-db" psql -XqAt -U supabase_admin -d postgres -c "select current_setting('server_version_num')::int / 10000 || ' ' || count(*) from public.notes")" = "17 2" ] || fail "the new read copy is not a copy on 17"
answer=$(postgres POST "{\"action\":\"undo\",\"confirm\":\"$ref\"}")
[[ $(status_of "$answer") = 4?? ]] && grep -q 'read copy' <<<"$answer" || fail "going back with a read copy answered $answer"
ok "removing the read copy" "$(studio DELETE "/api/platform/projects/$ref/copies/$copy")"
echo "a new read copy follows on 17, and going back asks for its removal too"

step "A backup from before the move: into this project on 17, and into a new one on 15"
answer=$(studio POST "/api/platform/database/$ref/backups/restore" "{\"name\":\"$before\",\"target\":\"new-project\",\"projectName\":\"Around restored\"}")
ok "restoring into a new project" "$answer"
for attempt in $(seq 100); do
  state=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "(lambda n: n['state'] + ' ' + str(n.get('error')) + ' ' + str(n.get('ref')))(d['socket']['newProject'] or {'state': 'none'})")
  [[ $state = 'done None '* ]] && break
  [[ $state != failed* ]] && [ "$attempt" -lt 100 ] || fail "the new project is $state"
  sleep 3
done
restored=${state##* }
[ "$(docker exec "socket-$restored-db" psql -XqAt -U postgres -d postgres -c "select current_setting('server_version_num')::int / 10000 || ' ' || string_agg(body, ',') from public.notes")" = "15 before the move" ] || fail "the new project does not have the data on 15"
ok "deleting the restored project" "$(studio DELETE "/api/platform/projects/$restored")"
ok "restoring the backup" "$(studio POST "/api/platform/database/$ref/backups/restore" "{\"name\":\"$before\",\"confirm\":\"$ref\"}")"
sleep 5
for attempt in $(seq 100); do
  [ "$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "bool(d['socket']['running'])" 2>/dev/null)" = False ] &&
    [ "$(in_db "select string_agg(body, ',') from public.notes" 2>/dev/null)" = "before the move" ] && break
  [ "$attempt" -lt 100 ] || fail "the backup from before the move was not restored: $(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "d['socket']['lastError']")"
  sleep 3
done
[ "$(major)" = 17 ] || fail "the restore changed the version"
around "before the move"

step "Go back to 15 with everything around it"
ok "going back" "$(postgres POST "{\"action\":\"undo\",\"confirm\":\"$ref\"}")"
wait_done 15 done
around "before the move"

step "Clean up"
ok "deleting the pipeline" "$(studio DELETE "$pipelines/$pipeline")"
ok "deleting the project" "$(studio DELETE "/api/platform/projects/$ref")"
[ -z "$(docker ps -aq --filter "name=socket-$branch_ref")" ] || fail "the branch of the deleted project still runs"
echo "the project's branch went with it"

step "A project on 15 on a joined server: it says that it cannot move, and a copy of it stays on 15"
network=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' default-kong | awk '{print $1}')
docker rm -f socket-node >/dev/null 2>&1 || true
docker volume rm socket-node >/dev/null 2>&1 || true
answer=$(studio POST /api/self-hosted/servers "{\"name\":\"Around check $(date +%s)\",\"location\":\"Frankfurt, Germany\",\"coordinates\":\"50.11,8.68\",\"hub\":\"http://default-kong:8000\"}")
ok "adding a server" "$answer"
server=$(body_of "$answer" | json "d['server']['id']")
command=$(body_of "$answer" | json "d['command']")
eval "${command/docker run -d/docker run -d --network $network}" >/dev/null
for attempt in $(seq 40); do
  [ "$(body_of "$(studio GET /api/self-hosted/servers)" | json "next((s['state'] for s in d['servers'] if s['id'] == '$server'), 'missing')")" = connected ] && break
  [ "$attempt" -lt 40 ] || fail "the joined server did not connect"
  sleep 2
done
answer=$(studio POST /api/platform/projects "{\"name\":\"Around far\",\"organization_slug\":\"default\",\"server_id\":\"$server\",\"postgres_engine\":\"15\"}")
ok "creating a project on the joined server" "$answer"
ref=$(body_of "$answer" | json "d['ref']")
db=socket-$(body_of "$answer" | json "d.get('internal_ref') or d['ref']")-db
wait_ready "$ref"
[ "$(major)" = 15 ] || fail "the project on the joined server is on $(major)"
in_db "create table public.notes (id int primary key, body text); insert into public.notes values (1, 'far away')"
answer=$(postgres)
body_of "$answer" | json "d['unavailable']" | grep -q 'joined server' || fail "the page does not say why it cannot move: $answer"
answer=$(postgres POST '{"action":"check"}')
[[ $(status_of "$answer") = 4?? ]] && grep -q 'joined server' <<<"$answer" || fail "checking a project on a joined server answered $answer"
answer=$(studio POST "/api/platform/projects/$ref/copy" '{"name":"Around near"}')
ok "copying the project to the main server" "$answer"
for attempt in $(seq 100); do
  answer=$(studio GET "/api/platform/projects/$ref/copy")
  state=$(body_of "$answer" | json "d['copy']['state']" 2>/dev/null || true)
  [ "$state" = done ] && break
  [ "$state" != failed ] && [ "$attempt" -lt 100 ] || fail "the copy is $state: $(body_of "$answer")"
  sleep 3
done
near=$(body_of "$answer" | json "d['copy']['targetId']")
near_db=$(body_of "$answer" | json "d['copy']['targetRef']")
[ "$(docker exec "socket-$near_db-db" psql -XqAt -U postgres -d postgres -c "select current_setting('server_version_num')::int / 10000 || ' ' || body from public.notes")" = "15 far away" ] || fail "the copy is not on 15 with the data"
ok "deleting the copy" "$(studio DELETE "/api/platform/projects/$near")"
ok "deleting the project on the joined server" "$(studio DELETE "/api/platform/projects/$ref")"
docker rm -f socket-node >/dev/null

printf '\nA project moves to Postgres 17 and back with everything around it on %s.\n' "$(uname -m)"
