#!/usr/bin/env bash
# Moves databases with real data from Postgres 15 to 17 and back, on whatever processor this
# machine has: the first project and one with a stack of its own, through the same requests
# the page Database > Postgres version makes.
#
#   tests/stack/postgres-17.sh      in the folder with docker-compose.yml and .env, on a stack
#                                   that was started without SOCKET_POSTGRES
#
# It fills both projects, moves them, compares everything, redeploys the stack, cuts a move
# off halfway, goes back and removes the copies. It leaves both on 17.
# It is for a throwaway install only. NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
here=$(cd "$(dirname "$0")" && pwd)
jar=$(mktemp)
work=$(mktemp -d)
trap 'stop_watching 2>/dev/null; rm -rf "$jar" "$work"' EXIT
root=
[ "$(id -u)" = 0 ] || root=sudo

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
studio() {
  local method=$1 path=$2 body=${3:-}
  curl -sS -m 200 -b "$jar" -c "$jar" -X "$method" -w '\n%{http_code}' \
    ${body:+-H 'Content-Type: application/json' -d "$body"} "$base$path"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }

# ---- One project: what it is called where

ref=default internal=default public= secret= project_public= project_secret=
use() { # default, or project
  if [ "$1" = default ]; then
    ref=default internal=default
    api=$base public=$(env_value ANON_KEY) secret=$(env_value SERVICE_ROLE_KEY)
  else
    ref=$project_ref internal=$project_internal
    api=$project_api public=$project_public secret=$project_secret
  fi
  db=$([ "$internal" = default ] && echo default-db || echo "socket-$internal-db")
  folder=$([ "$internal" = default ] && echo /app/backups || echo "/app/backups/projects/$internal")
}
psql_as() { local user=$1; shift; docker exec -i "$db" psql -h localhost -U "$user" -d postgres -Xq -v ON_ERROR_STOP=1 "$@"; }
query() { psql_as postgres -At -c "$1"; }
request() { # key, method, path, then curl arguments. Prints the body, then the status.
  local key=$1 method=$2 path=$3
  shift 3
  curl -sS -m 60 -X "$method" -w '\n%{http_code}' -H "apikey: $key" -H "Authorization: Bearer $key" "$@" "$api$path"
}
postgres() { studio "${1:-GET}" "/api/platform/projects/$ref/postgres" "${2:-}"; }
major() { body_of "$(postgres)" | json "d['major']"; }

# ---- What has to be the same afterwards

# One line per table: how many rows, and a sum over the text of each
fingerprint() {
  psql_as supabase_admin -At <<'SQL'
set timezone = 'UTC';
select format('%I.%I ', n.nspname, c.relname) || (xpath('/row/x/text()', query_to_xml(format(
         'select count(*) || '' '' || coalesce(sum(hashtextextended(%s, 0)::numeric), 0) as x from only %I.%I t',
         -- The queues of 17 have one more column, for headers
         case n.nspname when 'pgmq' then '(to_jsonb(t) - ''headers'')::text' else 't::text' end,
         n.nspname, c.relname), false, true, '')))[1]
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind = 'r' and n.nspname in ('shop', 'public', 'auth', 'storage', 'pgmq')
   and format('%I.%I', n.nspname, c.relname) not in ('pgmq.meta', 'public.pg17_ticks', 'public.pg17_hooks')
 order by 1;
select 'job ' || jobname || ' ' || schedule || ' ' || active || ' ' || command from cron.job order by 1;
select 'secret ' || name || ' ' || md5(decrypted_secret) from vault.decrypted_secrets order by 1;
select 'index ' || md5(string_agg(indexdef, ';' order by indexname)) from pg_indexes where schemaname = 'shop';
select 'policy ' || policyname || roles::text || cmd || coalesce(qual, '') from pg_policies where schemaname = 'shop' order by 1;
select 'extension ' || extname from pg_extension
 where extname not in ('pgsodium', 'pgjwt', 'pg_graphql', 'supautils') order by 1;
select 'role ' || rolname || ' ' || rolcanlogin || ' ' || rolconnlimit || ' ' || coalesce(rolconfig::text, '')
  from pg_roles where rolname ~ '^reporting' order by 1;
select 'publication ' || pubname || ' ' || schemaname || '.' || tablename from pg_publication_tables order by 1;
SQL
}
same_as_before() {
  fingerprint >"$work/$internal.after"
  diff "$work/$internal.before" "$work/$internal.after" || fail "$ref: the data is not the same"
  echo "$ref: $(wc -l <"$work/$internal.after") lines about tables, jobs, secrets, roles and rules are the same"
}

# What a person's SQL may do and may not, which has to be the same on both versions
owner_sql() { SOCKET_JAR=$jar "$here/owner-sql.sh" "$ref" "$db" "$@"; }

fill() {
  psql_as postgres -o /dev/null -f - <"$here/postgres-17/seed.sql" 2>&1 | grep -v NOTICE || true
  [ "$(query 'select count(*) from shop.orders')" = 40002 ] || fail "$ref: the test data is not complete"
  query "create table public.pg17_hooks (id bigserial primary key, type text, \"table\" text, schema text, record jsonb, old_record jsonb);
    create table public.pg17_calls (id int primary key);
    create table public.pg17_ticks (at timestamptz default now());
    create trigger pg17_hook after insert on public.pg17_calls for each row execute function supabase_functions.http_request(
      'http://$gateway${api#$base}/rest/v1/pg17_hooks', 'POST',
      '{\"Content-type\":\"application/json\",\"apikey\":\"$secret\",\"Authorization\":\"Bearer $secret\"}', '{}', '5000');
    select cron.schedule('pg17-tick', '5 seconds', 'insert into public.pg17_ticks default values');
    alter publication supabase_realtime add table public.pg17_calls;
    notify pgrst, 'reload schema';" >/dev/null
  answer=$(request "$secret" POST /auth/v1/admin/users -H 'Content-Type: application/json' \
    -d "{\"email\":\"$1\",\"password\":\"$2\",\"email_confirm\":true}")
  [[ $(status_of "$answer") = 20? ]] || fail "$ref: adding a person answered $(status_of "$answer"): $(body_of "$answer")"
  answer=$(request "$secret" POST /storage/v1/bucket -H 'Content-Type: application/json' -d '{"name":"pg17","public":false}')
  [ "$(status_of "$answer")" = 200 ] || fail "$ref: making a bucket answered $(status_of "$answer"): $(body_of "$answer")"
  answer=$(request "$secret" POST /storage/v1/object/pg17/letter.txt -H 'Content-Type: text/plain' --data-binary 'a letter')
  [ "$(status_of "$answer")" = 200 ] || fail "$ref: storing a file answered $(status_of "$answer"): $(body_of "$answer")"
  owner_sql
  sleep 1
  fingerprint >"$work/$internal.before"
  echo "$ref: $(wc -l <"$work/$internal.before") lines to compare, $(query 'select pg_size_pretty(pg_database_size(current_database()))')"
}

# Prints "listening" once Realtime follows the table, then "heard" when a new row arrives
listen() { # address below the gateway
  docker exec -i -e SOCKET_KEY="$secret" default-studio node --input-type=module - "ws://$gateway${api#$base}/realtime/v1/websocket" <<'JS'
const key = process.env.SOCKET_KEY
const socket = new WebSocket(`${process.argv[2]}?apikey=${key}&vsn=1.0.0`)
const end = (code, text) => (console.log(text), process.exit(code))
setTimeout(() => end(1, 'nothing arrived'), 60_000)
socket.onerror = () => end(1, 'no connection')
socket.onopen = () =>
  socket.send(JSON.stringify({ topic: 'realtime:pg17', event: 'phx_join', ref: '1', join_ref: '1', payload: {
    access_token: key,
    config: { postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'pg17_calls' }] },
  } }))
socket.onmessage = ({ data }) => {
  const { event, payload } = JSON.parse(data)
  if (event === 'system' && payload.extension === 'postgres_changes') {
    if (payload.status !== 'ok') end(1, payload.message)
    console.log('listening')
  }
  if (event === 'postgres_changes') end(0, 'heard')
}
JS
}

# What people and apps do with the project
works() { # email, password, a number not used before
  local ticks path listener second
  for path in '/rest/v1/pg17_calls?select=id' /auth/v1/settings /storage/v1/bucket; do
    for attempt in $(seq 40); do
      answer=$(request "$secret" GET "$path" || true)
      [ "$(status_of "$answer")" = 200 ] && break
      [ "$attempt" -lt 40 ] || fail "$ref: $path answered $(status_of "$answer")"
      sleep 3
    done
  done
  answer=$(request "$public" POST '/auth/v1/token?grant_type=password' -H 'Content-Type: application/json' -d "{\"email\":\"$1\",\"password\":\"$2\"}")
  [ "$(status_of "$answer")" = 200 ] || fail "$ref: the person from before cannot sign in: $(status_of "$answer")"
  answer=$(request "$secret" GET /storage/v1/object/pg17/letter.txt)
  [ "$(body_of "$answer")" = 'a letter' ] || fail "$ref: the file from before answered $(status_of "$answer")"
  # Whether the address answers is a setting of the Data API, so the database is asked itself
  answer=$(query "set role anon; select graphql_public.graphql(query := '{ __typename }')")
  grep -q '"__typename"' <<<"$answer" || fail "$ref: GraphQL answered $answer"
  # A new row reaches apps that listen
  for attempt in $(seq 5); do
    listen >"$work/heard" 2>&1 &
    listener=$!
    for second in $(seq 30); do grep -q . "$work/heard" && break; sleep 1; done
    grep -q listening "$work/heard" && break
    wait "$listener" || true
    [ "$attempt" -lt 5 ] || fail "$ref: Realtime does not follow a table: $(cat "$work/heard")"
    sleep 5
  done
  # A row that was added is told to an address: the database's own web requests
  answer=$(request "$secret" POST /rest/v1/pg17_calls -H 'Content-Type: application/json' -d "{\"id\":$3}")
  [ "$(status_of "$answer")" = 201 ] || fail "$ref: adding a row answered $(status_of "$answer"): $(body_of "$answer")"
  ticks=$(query 'select count(*) from public.pg17_ticks')
  for attempt in $(seq 20); do
    [ "$(query "select count(*) from public.pg17_hooks where record->>'id' = '$3'")" = 1 ] &&
      [ "$(query 'select count(*) from public.pg17_ticks')" -gt "$ticks" ] && break
    [ "$attempt" -lt 20 ] || fail "$ref: a webhook did not arrive or a scheduled job did not run"
    sleep 2
  done
  wait "$listener" || { about_realtime "$(($3 + 1000))"; fail "$ref: Realtime did not tell about a new row: $(tail -n 1 "$work/heard")"; }
  # A login an operator made, with its own password and settings. The rules on the table let it
  # read no rows, before and after.
  [ "$(docker exec -e PGPASSWORD=Report-password-42 "$db" \
    psql -h "$db" -U reporting -d postgres -XqAt -c 'show statement_timeout; select count(*) from orders')" = $'7s\n0' ] ||
    fail "$ref: the reporting login does not work"
  [ "$(query "select (pgmq.send('emails', '{\"new\":true}')) is not null")" = t ] || fail "$ref: the queue takes no message"
  query "delete from public.pg17_calls where id = $3; delete from pgmq.q_emails where message ? 'new'" >/dev/null
  echo "$ref: sign-in, files, GraphQL, Realtime, webhooks, scheduled jobs, queues and a made login work"
}

# ---- What to read when something went wrong

# The container of a new database goes when its move fails, so its log is followed from the start
watcher=
watch_next() {
  (
    following= last=
    for second in $(seq 900); do
      now=$(docker inspect -f 'state {{.State.Status}}, exit {{.State.ExitCode}}, out of memory {{.State.OOMKilled}}, restarts {{.RestartCount}}, started {{.State.StartedAt}}' "$db-next" 2>/dev/null || true)
      [ "$now" = "$last" ] || { echo "$(date -u +%T) ${now:-no container}" >>"$work/$internal.next-state"; last=$now; }
      if [ -n "$now" ] && [ -z "$following" ]; then
        docker logs -f "$db-next" >>"$work/$internal.next" 2>&1 &
        following=$!
      elif [ -z "$now" ] && [ -n "$following" ]; then
        following=
      fi
      sleep 1
    done
  ) &
  watcher=$!
}
stop_watching() { [ -z "$watcher" ] || { kill "$watcher" 2>/dev/null || true; wait "$watcher" 2>/dev/null || true; watcher=; }; }
short() { grep -vi password | sed -E 's/(was running: ).*(GRANT|REVOKE|DO ).*/\1a statement about rights/I' | cut -c1-300; }
machine() {
  echo "--- the machine"
  free -m | sed -n 1,2p
  df -h / | tail -n 1
  $root dmesg -T 2>/dev/null | grep -iE 'killed process|out of memory|segfault|trap ' | grep -v 'deno\[' | tail -n 15 || true
}
about_the_move() {
  {
    echo "--- the container $db-next"
    tail -n 20 "$work/$internal.next-state" 2>/dev/null || true
    echo "--- what its database said about itself"
    grep -E 'FATAL|PANIC|terminated by|database system|recovery|redo |shutdown|shutting|signal|crash' "$work/$internal.next" 2>/dev/null | short | tail -n 50 || true
    echo "--- the end of its log"
    short <"$work/$internal.next" 2>/dev/null | tail -n 30 || true
    machine
  } >&2
}
about_realtime() { # a number not used before
  {
    echo "--- the listener"
    cat "$work/heard"
    echo "--- the database: slots, and who reads"
    psql_as supabase_admin -At -c "select now(); select slot_name, plugin, temporary, active, active_pid, restart_lsn, confirmed_flush_lsn, pg_current_wal_lsn() from pg_replication_slots;
      select pid, usename, application_name, client_addr, backend_start, state, wait_event, left(query, 100) from pg_stat_activity where application_name ilike '%realtime%' or backend_type = 'walsender';
      select count(*) || ' subscriptions' from realtime.subscription; select * from pg_publication_tables where tablename = 'pg17_calls'" || true
    echo "--- Realtime"
    docker logs --since 6m default-realtime 2>&1 | grep -vE '/api/broadcast|/health|api/tenants' | tail -n 60 | cut -c1-300 || true
    machine
    echo "--- a second listener, and one more row"
    listen >"$work/again" 2>&1 &
    again=$!
    for second in $(seq 30); do grep -q . "$work/again" && break; sleep 1; done
    request "$secret" POST /rest/v1/pg17_calls -H 'Content-Type: application/json' -d "{\"id\":$1}" | tail -n 1
    wait "$again" || true
    cat "$work/again"
  } >&2
}

# ---- The buttons

wait_done() { # major it has to be on at the end, how the job has to end
  local answer state
  for attempt in $(seq 200); do
    answer=$(postgres 2>/dev/null || true)
    if [ "$(status_of "$answer")" = 200 ] && [ "$(body_of "$answer" | json "d['busy']")" = False ]; then
      state=$(body_of "$answer" | json "(d['job'] or {}).get('state')")
      stop_watching
      if [ "$state" != "$2" ]; then
        echo "$ref: the job ended with $state: $(body_of "$answer" | json "(d['job'] or {}).get('error')")" >&2
        about_the_move
        # A move that ends by itself leaves the old database as it was: each row is compared
        [ "$2 $state" != 'done failed' ] || same_as_before
        fail "$ref: the job ended with $state"
      fi
      # Also worth reading when the move got through all the same
      if grep -qE 'terminated by signal|PANIC|not properly shut down' "$work/$internal.next" 2>/dev/null; then
        echo "$ref: the new database stopped once while it was filled" >&2
        about_the_move
      fi
      [ "$(body_of "$answer" | json "d['major']")" = "$1" ] || fail "$ref: expected Postgres $1: $(body_of "$answer" | head -c 600)"
      break
    fi
    [ "$attempt" -lt 200 ] || fail "$ref: not finished after ten minutes: $(head -c 600 <<<"$answer")"
    sleep 3
  done
  [ "$(query "select current_setting('server_version_num')::int / 10000")" = "$1" ] || fail "$ref: the database itself is another version"
}
ask() { # body. A new project gets its first backup by itself, and Socket does one thing at a time.
  for attempt in $(seq 40); do
    answer=$(postgres POST "$1")
    body_of "$answer" | grep -q 'backup or restore of this project is already running' || return 0
    sleep 3
  done
}
press() { # action
  ask "{\"action\":\"$1\",\"confirm\":\"$ref\"}"
  [[ $(status_of "$answer") = 20? ]] || fail "$ref: $1 answered $(status_of "$answer"): $(body_of "$answer")"
  [ "$1" != move ] || { rm -f "$work/$internal.next" "$work/$internal.next-state"; stop_watching; watch_next; }
}
check_passes() {
  ask '{"action":"check"}'
  [ "$(body_of "$answer" | json "d['ok']")" = True ] || fail "$ref cannot move: $(body_of "$answer")"
  body_of "$answer" | json "'about %s seconds offline, %s MB needed, %s MB free' % (d['stopSeconds'], d['neededBytes'] >> 20, d['freeBytes'] >> 20)"
}
cut_off_at() { # step. Kills the worker the way a crash does, and lets it start again by itself.
  local now
  press move
  for attempt in $(seq 1500); do
    now=$(docker exec default-studio cat "$folder/job.json" 2>/dev/null |
      json "next((s['key'] for s in d['steps'] if s['state'] == 'running'), '')" 2>/dev/null || true)
    [ "$now" = "$1" ] && break
    [ "$attempt" -lt 1500 ] || fail "$ref: the move never reached $1"
    sleep 0.1
  done
  $root kill -9 "$(docker inspect -f '{{.State.Pid}}' "default-backup-job-$internal")"
  echo "$ref: the worker was killed at $1"
}

# ---------------------------------------------------------------------------

step "Machine: $(uname -m)"
login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
[ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ] || fail "sign-in failed"
use default
[ "$(major)" = 15 ] || fail "the first project has to be on Postgres 15 for this test"

step "Two new projects: one on 15, and one that gets the newest version"
make_project() { # name, more fields. Prints the answer once the project is healthy.
  local made ref
  made=$(studio POST /api/platform/projects "{\"name\":\"$1\",\"organization_slug\":\"default\",\"db_pass\":\"Throwaway-pass-1\"$2}")
  [ "$(status_of "$made")" = 201 ] || fail "creating $1 answered $(status_of "$made")"
  ref=$(body_of "$made" | json "d['ref']")
  for attempt in $(seq 90); do
    [ "$(body_of "$(studio GET "/api/platform/projects/$ref/status")" | json "d.get('status')" 2>/dev/null)" = ACTIVE_HEALTHY ] && break
    [ "$attempt" -lt 90 ] || fail "$1 is not ready after three minutes"
    sleep 2
  done
  body_of "$made"
}
gateway=$(docker inspect -f '{{.Name}}' default-kong | tr -d /):8000
make_project "Newest check" '' >"$work/newest.json"
project_ref=$(json "d['ref']" <"$work/newest.json")
project_internal=$(json "d.get('internal_ref') or d['ref']" <"$work/newest.json")
project_api=$base/projects/$project_ref
use project
[ "$(major)" = 17 ] || fail "a new project did not get Postgres 17"
make_project "Moving check" ',"postgres_engine":"15"' >"$work/fifteen.json"
project_ref=$(json "d['ref']" <"$work/fifteen.json")
project_internal=$(json "d.get('internal_ref') or d['ref']" <"$work/fifteen.json")
project_api=$base/projects/$project_ref
project_public=$(json "d['anon_key']" <"$work/fifteen.json")
project_secret=$(json "d['service_role_key']" <"$work/fifteen.json")
use project
[ "$(major)" = 15 ] || fail "a new project on 15 got something else"
echo "a new project gets 17, and 15 when it is asked for"

step "Fill both databases with one of everything"
for which in default project; do
  use $which
  fill "$which@example.com" 'a long password 1'
  works "$which@example.com" 'a long password 1' 1
done
use default
answer=$(studio POST /api/v1/projects/default/api-keys '{"type":"secret","name":"pg17_check"}')
[ "$(status_of "$answer")" = 201 ] || fail "making an API key answered $(status_of "$answer")"
made_key=$(body_of "$answer" | json "d['api_key']")
made_key_works() {
  for attempt in $(seq 20); do
    code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $made_key" -H "Authorization: Bearer $made_key" "$base/rest/v1/pg17_calls" || true)
    [ "$code" = 200 ] && return 0
    sleep 3
  done
  fail "an API key made before the move answered $code"
}
made_key_works

step "An extension that 17 does not have: refused, and nothing changes"
use project
fingerprint >"$work/$internal.before"
psql_as supabase_admin -c 'create extension plv8' >/dev/null
ask '{"action":"check"}'
[ "$(body_of "$answer" | json "d['ok']")" = False ] || fail "the check did not see plv8"
body_of "$answer" | json "d['problems'][0]" | grep plv8 || fail "the check does not name plv8"
ask "{\"action\":\"move\",\"confirm\":\"$ref\"}"
wait_done 15 failed
psql_as supabase_admin -c 'drop extension plv8' >/dev/null
same_as_before

step "A move that is cut off halfway goes back to 15 by itself"
use project
check_passes
fingerprint >"$work/$internal.before"
cut_off_at switch
wait_done 15 failed
same_as_before
works project@example.com 'a long password 1' 2
use default
check_passes
fingerprint >"$work/$internal.before"
cut_off_at copy
wait_done 15 failed
same_as_before
works default@example.com 'a long password 1' 2
made_key_works

step "Move both projects to Postgres 17"
for which in project default; do
  use $which
  query 'select cron.alter_job(jobid, active := false) from cron.job where jobname = $$pg17-tick$$' >/dev/null
  fingerprint >"$work/$internal.before"
  press move
  wait_done 17 done
  same_as_before
  # At once, before anything had time to put a rule back
  [ "$(query "select pg_has_role('postgres', 'pg_write_all_data', 'member')")" = f ] || fail "$ref: the owner may write everywhere"
  ! psql_as postgres -c 'grant pg_write_all_data to postgres' >/dev/null 2>&1 || fail "$ref: the owner can give itself the right to write everywhere"
  owner_sql kept
  owner_sql
  body_of "$(postgres)" | json "'%(tables)s tables with %(rows)s rows compared' % d['move']['report']"
  query 'select cron.alter_job(jobid, active := true) from cron.job where jobname = $$pg17-tick$$' >/dev/null
  works $which@example.com 'a long password 1' 3
done
made_key_works
[ "$(status_of "$(studio GET "/api/platform/projects/$project_ref/status")")" = 200 ] || fail "the first project forgot the other one"

step "A redeploy makes every container again, and the first project stays on 17"
# SOCKET_STACK_SERVICES names the services of an install that runs only some of them
read -ra only <<<"${SOCKET_STACK_SERVICES:-}"
docker compose up -d --force-recreate --quiet-pull ${only[@]+--no-deps "${only[@]}"} >/dev/null 2>&1
for attempt in $(seq 90); do
  bad=$(docker compose ps -a --format '{{.Service}} {{.State}} {{.ExitCode}} {{.Health}}' |
    awk '{ if ($2 == "exited" && $3 == 0) next; if ($2 != "running" || ($4 != "" && $4 != "healthy")) print }')
  [ -z "$bad" ] && break
  [ "$attempt" -lt 90 ] || fail "not healthy after the redeploy: $bad"
  sleep 5
done
use default
[ "$(query "select current_setting('server_version_num')::int / 10000")" = 17 ] || fail "the redeploy went back to 15"
# The database ran on while the gateway got a new address, which its web requests remember for
# up to a minute
sleep 60
works default@example.com 'a long password 1' 4
made_key_works
docker rm -f default-db-17 >/dev/null
for attempt in $(seq 40); do
  [ "$(query 'select 1' 2>/dev/null)" = 1 ] && break
  [ "$attempt" -lt 40 ] || fail "the database container did not come back after it was removed"
  sleep 3
done
works default@example.com 'a long password 1' 5
echo "and its container comes back when it is removed"

step "Back up and restore on 17"
for which in project default; do
  use $which
  known=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" | json "' '.join(b['name'] for b in d['socket']['backups'])")
  [ "$(status_of "$(studio POST "/api/platform/database/$ref/backups")")" = 202 ] || fail "$ref: no backup was started"
  for attempt in $(seq 90); do
    backup=$(body_of "$(studio GET "/api/platform/database/$ref/backups")" |
      KNOWN="$known" json "next((b['name'] for b in d['socket']['backups'] if b['name'] not in os.environ['KNOWN'].split()), '')" 2>/dev/null || true)
    [ -n "$backup" ] && break
    [ "$attempt" -lt 90 ] || fail "$ref: no backup after three minutes"
    sleep 2
  done
  query 'delete from shop.orders' >/dev/null
  if [ "$which" = default ]; then ./restore-backup.sh "$backup" --yes; else ./restore-backup.sh --project "$internal" "$backup" --yes; fi
  [ "$(query 'select count(*) from shop.orders')" = 40002 ] || fail "$ref: the restore did not bring the rows back"
  works $which@example.com 'a long password 1' 6
done

step "Go back to 15: what was written since the move stays in a backup"
for which in project default; do
  use $which
  query "create table public.pg17_since (id int)" >/dev/null
  press undo
  wait_done 15 done
  same_as_before
  [ -z "$(query "select to_regclass('public.pg17_since')")" ] || fail "$ref: the old database has a table from after the move"
  saved=$(body_of "$(postgres)" | json "d['move']['backupAtUndo']")
  docker exec default-studio pg_restore --list "$folder/$saved" | grep pg17_since >/dev/null || fail "$ref: the backup made before going back lacks the newer table"
  query 'select cron.alter_job(jobid, active := true) from cron.job where jobname = $$pg17-tick$$' >/dev/null
  works $which@example.com 'a long password 1' 7
done
made_key_works

step "Remove the copy that is not in use, move again, and remove the old database"
for which in project default; do
  use $which
  press remove-copy
  query 'select cron.alter_job(jobid, active := false) from cron.job where jobname = $$pg17-tick$$' >/dev/null
  fingerprint >"$work/$internal.before"
  press move
  wait_done 17 done
  same_as_before
  press remove-copy
  query 'select cron.unschedule($$pg17-tick$$)' >/dev/null
  query "select cron.schedule('pg17-tick', '5 seconds', 'insert into public.pg17_ticks default values')" >/dev/null
  works $which@example.com 'a long password 1' 8
  query 'select cron.unschedule($$pg17-tick$$)' >/dev/null
  answer=$(postgres POST '{"action":"undo","confirm":"'"$ref"'"}')
  [[ $(status_of "$answer") = 4?? ]] || { wait_done 17 failed; }
done
docker compose restart db provisioner >/dev/null 2>&1
for attempt in $(seq 40); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' default-provisioner)" = healthy ] && break
  [ "$attempt" -lt 40 ] || fail "the project helper does not answer after a restart"
  sleep 3
done
use default
for attempt in $(seq 40); do
  [ "$(query 'select count(*) from shop.orders' 2>/dev/null)" = 40002 ] && break
  [ "$attempt" -lt 40 ] || fail "the first project's data is not there after a restart without its old copy"
  sleep 3
done

step "Delete the two projects"
for file in newest fifteen; do
  answer=$(studio DELETE "/api/platform/projects/$(json "d['ref']" <"$work/$file.json")")
  [ "$(status_of "$answer")" = 200 ] || fail "deleting a project answered $(status_of "$answer"): $(body_of "$answer")"
done

printf '\nThe move to Postgres 17 works on %s.\n' "$(uname -m)"
