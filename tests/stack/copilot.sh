#!/usr/bin/env bash
# Talks to Project Copilot through the dashboard of a started stack: no answers without a model,
# what it may look up for each role, that nothing runs before the press on Run, and that a chat
# belongs to one person in one project. A stand-in answers for OpenAI, so no key is needed and
# nothing leaves the machine (ai/tests/support/stand_in_model.py).
#
#   tests/stack/copilot.sh          in the folder with docker-compose.yml and .env
#
# It starts the AI service again with other settings, and adds tables, logins and a project, so
# it is for a throwaway install only. NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

here=$(cd "$(dirname "$0")/../.." && pwd)
base=${SOCKET_URL:-http://localhost:8000}
work=$(mktemp -d)
changed=no
clean_up() {
  docker rm -f stack-check-model >/dev/null 2>&1 || true
  [ $changed = no ] || docker compose up -d --no-deps project-api >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap clean_up EXIT
env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
step() { printf '\n== %s\n' "$*"; }
fail() {
  echo "FAILED: $*" >&2
  docker logs --tail 30 default-project-api 2>&1 | sed -E 's/eyJ[A-Za-z0-9_.-]+/[key]/g' >&2
  exit 1
}
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
body_of() { sed '$d' <<<"$1"; }
status_of() { tail -n 1 <<<"$1"; }
as() { # person, method, path, optional JSON. Prints the body, then the status on the last line.
  curl -sS -m 60 -b "$work/$1" -c "$work/$1" -X "$2" -w '\n%{http_code}' -H "Origin: $base" \
    ${4:+-H 'Content-Type: application/json' -d "$4"} "$base$3"
}
expect() { # status, person, method, path, optional JSON. Leaves the body in $body.
  local answer
  answer=$(as "$2" "$3" "$4" "${5:-}")
  body=$(body_of "$answer")
  [[ " $1 " == *" $(status_of "$answer") "* ]] ||
    fail "$3 $4 answered $(status_of "$answer") for $2, expected $1: $(head -c 400 <<<"$body")"
}
sql() { docker exec -i default-db psql -X -U supabase_admin -d postgres -qtA -v ON_ERROR_STOP=1 -c "$1"; }
message() { python3 -c 'import json,sys; print(json.dumps({"message": sys.argv[1]}))' "$1"; }
copilot=/api/platform/project-api/default/project-copilot
session_of() { expect 200 "$1" GET "${2:-$copilot}/sessions"; json 'd["session"]["id"]' <<<"$body"; }
ask() { # person, question. Leaves the events, one JSON a line, in $work/events.
  local session
  session=$(session_of "$1")
  curl -sS -N -m 90 -b "$work/$1" -H "Origin: $base" -H 'Content-Type: application/json' \
    -H 'Accept-Encoding: gzip, br' -D "$work/headers" -d "$(message "$2")" \
    "$base$copilot/sessions/$session/chat" >"$work/answer"
  ! grep -qi '^content-encoding' "$work/headers" || fail "an answer is compressed, so it would show only when it is over"
  sed -n 's/^data: //p' "$work/answer" >"$work/events"
  tail -n 1 "$work/events" | grep -q '"event":"complete"' || fail "no whole answer to '$2': $(tail -c 800 "$work/answer")"
}
event() { # kind, expression over the events of that kind
  python3 -c "import json,sys; d=[e for e in map(json.loads, open('$work/events')) if e['event']==sys.argv[1]]; print($2)" "$1"
}
failed() { # Whether the last tool answered the model with an error, as True or False
  told | json '"error" in json.loads(json.loads(d[-1]["content"])["data"]) if d[-1]["role"] == "tool" else "no tool was called"'
}
told() { docker exec default-project-api curl -sS http://stack-check-model:8080/last; }
propose() { # person, title, SQL. Leaves the id of the change in $change.
  ask "$1" "use propose_change $(python3 -c 'import json,sys; print(json.dumps({"title": sys.argv[1], "explanation": "A check", "sql": sys.argv[2]}))' "$2" "$3")"
  change=$(event change 'd[0]["change"]["id"]')
}
press() { expect "$1" "$2" POST "$copilot/changes/$3" "{\"decision\":\"$4\"}"; } # status, person, change, decision
mark=$RANDOM$RANDOM
table=copilot_check_$mark

step "Without a model it says so and answers nothing"
expect 200 owner POST /api/self-hosted/sign-in "$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")"
expect 200 owner DELETE "$copilot/sessions/$(session_of owner)" # What a failed run left
expect 200 owner PATCH "$copilot/settings" '{"model":"auto","read_rows":false}'
session=$(session_of owner)
expect 200 owner GET "$copilot/settings"
if [ "$(json '(d["problem"], d["auto"])' <<<"$body")" = "(None, None)" ]; then
  expect 409 owner POST "$copilot/sessions/$session/chat" "$(message 'list my tables')"
  [ "$(json 'd["code"]' <<<"$body")" = no_model ] || fail "it answered $body"
  expect 200 owner GET "$copilot/sessions/$session/messages"
  [ "$(json 'len(d["messages"])' <<<"$body")" = 0 ] || fail "a refused question is in the chat: $(head -c 300 <<<"$body")"
  echo "refused, with the reason"
else
  echo "This stack has a key or no AI service: $body"
  [ -n "${SOCKET_COPILOT_HAS_KEY:-}" ] || fail "a new install has the AI service and no key"
fi

step "Start the AI service with a stand-in for OpenAI"
image=$(docker inspect -f '{{.Config.Image}}' default-project-api)
docker rm -f stack-check-model >/dev/null 2>&1 || true
docker run -d --name stack-check-model --network default-internal \
  -v "$here/ai/tests/support/stand_in_model.py:/stand_in_model.py:ro" \
  "$image" python /stand_in_model.py 8080 >/dev/null
cat >"$work/override.yml" <<'YML'
services:
  project-api:
    environment:
      OPENAI_API_KEY: stack-check-project-key
      OPENAI_API_BASE: http://stack-check-model:8080/v1
      OPENAI_BASE_URL: http://stack-check-model:8080/v1
YML
changed=yes
docker compose -f docker-compose.yml -f "$work/override.yml" up -d --no-deps project-api >/dev/null 2>&1 ||
  fail "the AI service did not start again"
for attempt in $(seq 60); do
  expect 200 owner GET "$copilot/settings"
  [ "$(json '(d["problem"] or {}).get("code") or d["auto"]' <<<"$body")" = gpt-5.2 ] && break
  [ "$attempt" -lt 60 ] || fail "the model is not there: $body"
  sleep 2
done
echo "$(json 'next(m["label"] for m in d["models"] if m["id"] == d["auto"])' <<<"$body") answers"

step "It looks at the project itself"
sql "create table public.$table (id int primary key, note text, api_token text);
     alter table public.$table enable row level security;
     create policy \"only mine\" on public.$table using (id = 1);
     create trigger \"tells a partner\" after insert on public.$table for each row when (new.id > 1000000)
       execute function supabase_functions.http_request('https://partner-$mark.example.com', 'POST', '{\"X-Partner\":\"header-$mark\"}', '{}', '1000');
     insert into public.$table values (1, 'first note $mark', 'token-$mark'), (2, 'second', null);" >/dev/null
ask owner "use list_tables {\"schema\": \"public\"}"
told | grep -q "$table" || fail "the tables did not reach the model"
[ "$(event tool 'len(d)')" = 1 ] || fail "nothing says that it is looking"
ask owner "use describe_tables {\"tables\": [\"public.$table\"]}"
told | grep -q 'only mine' || fail "the policy did not reach the model"
told | grep -q 'anon: SELECT' || fail "what the API may do with the table did not reach the model"
told | grep -q 'tells a partner' || fail "the trigger did not reach the model"
! told | grep -qE "header-$mark|partner-$mark" || fail "what a trigger hands to its function went to the model"
for tool in 'list_objects {"kind": "functions"}' 'list_objects {"kind": "extensions"}' 'list_objects {"kind": "enums"}' \
  'list_objects {"kind": "buckets"}' 'list_objects {"kind": "bucket_policies"}' 'read_logs {"service": "postgres"}' \
  'check_project {"kind": "security"}' 'check_project {"kind": "performance"}'; do
  ask owner "use $tool"
  [ "$(failed)" = False ] || fail "$tool: $(failed), $(told | tail -c 400)"
done
echo "tables, policies, functions, buckets, logs and checks"

step "Rows only when the project allows it, and no secrets with them"
ask owner "use read_rows {\"sql\": \"select * from $table\"}"
! told | grep -q "first note $mark" || fail "it read rows while that is switched off"
[ "$(event tool 'len(d)')" = 0 ] || fail "it was given a tool that is switched off"

# The same value where it can turn up beside a table: errors, statements, and requests in the logs
planted=planted$mark
sql "alter table public.$table add constraint ${table}_note unique (note); grant select on public.$table to anon;
     insert into public.$table values (7, '$planted')" >/dev/null
docker exec -i default-db psql -X -U supabase_admin -d postgres >/dev/null 2>&1 <<SQL || true
set log_min_messages = warning; set log_error_verbosity = verbose;
insert into public.$table values (8, '$planted');
select '$planted'::uuid;
do \$\$ begin raise exception 'nothing left of %', (select note from public.$table where id = 7); end \$\$;
do \$\$ begin raise exception 'relation "%" does not exist', (select note from public.$table where id = 7); end \$\$;
SQL
key=$(env_value ANON_KEY)
curl -sS -o /dev/null -H "apikey: $key" "$base/rest/v1/$table?note=eq.$planted&select=id"
curl -sS -o /dev/null -H "apikey: $key" "$base/storage/v1/object/public/none/$planted.png"
curl -sS -o /dev/null -H "apikey: $key" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$planted@example.com\",\"password\":\"not-the-password\"}" "$base/auth/v1/token?grant_type=password"
in_logs() { # service
  expect 200 owner GET "/api/platform/projects/default/logs?service=$1&search=$planted"
  json 'len(d["lines"])' <<<"$body"
}
for service in db kong; do
  for attempt in $(seq 30); do
    [ "$(in_logs $service)" = 0 ] || break
    [ "$attempt" -lt 30 ] || fail "the value never got into the logs of $service, so this checks nothing"
    sleep 2
  done
done
nothing_told() { ! told | grep -q "$planted" || fail "a value of a row went to the model: $1"; }
look_everywhere() {
  local tool
  while IFS= read -r tool; do
    ask owner "use $tool"
    nothing_told "$tool"
  done <<TOOLS
list_tables {}
describe_tables {"tables": ["public.$table"]}
list_objects {"kind": "functions"}
list_objects {"kind": "extensions"}
list_objects {"kind": "enums"}
list_objects {"kind": "buckets"}
list_objects {"kind": "bucket_policies"}
read_logs {"service": "postgres"}
read_logs {"service": "api"}
read_logs {"service": "auth"}
read_logs {"service": "storage"}
read_logs {"service": "realtime"}
check_project {"kind": "security"}
check_project {"kind": "performance"}
read_rows {"sql": "select * from $table"}
propose_change {"title": "Nothing", "explanation": "", "sql": "select 1"}
start_walkthrough {"id": "connect"}
TOOLS
}
look_everywhere
ask owner 'use read_logs {"service": "postgres"}'
told | grep -q "${table}_note" || fail "the error itself did not reach the model: $(told | tail -c 1500)"
ask owner 'use read_logs {"service": "api"}'
told | grep -q "/rest/v1/$table?note=" || fail "the request itself did not reach the model: $(told | tail -c 1500)"
ask owner "use read_logs {\"service\": \"postgres\", \"containing\": \"${planted%?}\"}"
[ "$(told | json 'json.loads(json.loads(d[-1]["content"])["data"])')" = '[]' ] || fail "a search tells whether a value is there"
for query in "insert into public.$table select 8, note from public.$table where id = 7" "select note from public.$table where id = 7" \
  "do \$\$ begin raise exception '%', (select note from public.$table where id = 7); end \$\$"; do
  propose owner "Fails or gives rows" "$query"
  press 200 owner "$change" run
  grep -q "$planted" <<<"$body" || fail "the person does not see the value: $body"
done
ask owner "and now"
nothing_told "what became of a change"
told | grep -q 'unique violation' || fail "the model does not learn why a change failed: $(told | tail -c 1500)"
echo "no value of a row in what 8 tools, errors and earlier changes gave the model"
expect 200 owner PATCH "$copilot/settings" '{"read_rows":true}'
read_rows() { ask "$1" "use read_rows $(python3 -c 'import json,sys; print(json.dumps({"sql": sys.argv[1]}))' "$2")"; } # person, SQL
read_rows owner "select id, note from $table"
told | grep -q "first note $mark" || fail "it did not read rows after it was allowed: $(told | tail -c 600)"
event complete 'd[0]["content"]' | grep -q "Not read.*api_token in public.$table" || fail "nobody tells the person that a column was left out"
! told | grep -q "token-$mark" || fail "a token went to the model"
ask owner 'use read_logs {"service": "postgres"}'
told | json 'd[-1]["content"]' | grep -q "${table}_note" || fail "the error did not reach the model"
! told | json 'd[-1]["content"]' | grep -q "$planted" || fail "a log line gave a value, which could be a secret"
expect 200 owner PATCH "$copilot/settings" '{"read_rows":false}'
ask owner "and now"
! told | grep -qE "$planted|first note $mark" || fail "answers from before still carry rows after the switch is off"
expect 200 owner PATCH "$copilot/settings" '{"read_rows":true}'
sql "delete from public.$table where id = 7" >/dev/null

# The secret column under every other name, and what runs with the rights of somebody else
sql "create view public.${table}_alias as select id, api_token as shown from public.$table;
     create view public.${table}_row as select to_jsonb(t) as j from public.$table t;
     create view public.${table}_twice as select shown from public.${table}_alias;
     create view public.${table}_open as select id, note from public.$table;
     create materialized view public.${table}_kept as select id, api_token as k from public.$table;
     create function public.${table}_get() returns text language sql security definer as 'select max(api_token) from public.$table';
     create function public.${table}_fails() returns text language plpgsql immutable security definer as
       'begin raise exception ''got %'', (select max(api_token) from public.$table); end';
     create view public.${table}_calls as select public.${table}_get() as x" >/dev/null
for query in "select * from ${table}_open" "select count(*) from $table" "with x as (select id from $table) select a.id, b.id from x a, x b" \
  "select to_jsonb(o) from ${table}_open o" "select id -- a remark
from $table" "select id, email from auth.users"; do
  read_rows owner "$query"
  [ "$(failed)" = False ] || fail "this read is fine and was refused: $query: $(told | tail -c 500)"
done
tried=0
while IFS= read -r query; do
  read_rows owner "$query"
  [ "$(failed)" = True ] || fail "this was not refused ($(failed)): $query"
  ! told | grep -q "token-$mark" || fail "a token went to the model with: $query"
  tried=$((tried + 1))
done <<SQL
select * from $table
table $table
select api_token as data from $table
select api_token::text as info from $table
select substr(api_token, 1, 3) from $table
select md5(api_token) from $table
select t from $table t
select t::text from $table t
select (t).api_token as x from $table t
select to_jsonb(t) from $table t
select row_to_json(t) from $table t
select json_agg(t) from $table t
select jsonb_path_query(to_jsonb(t), '\$.api_token') from $table t
select value from $table t, jsonb_each(to_jsonb(t))
select string_agg(api_token, ',') from $table
with x (k) as (table $table) select k from x
select a from unnest(array(select api_token from $table)) a
select v from $table t, lateral (select t.api_token) l (v)
select a.id from $table a join $table b using (api_token)
select id from $table a natural join $table b
select id from $table order by api_token
select id from $table where api_token > 't'
select case when api_token like 't%' then 1 end from $table
select count(api_token) from $table
select api_token::int from $table
select * from ${table}_alias
select shown from ${table}_twice
select * from ${table}_row
select k from ${table}_kept
select x from ${table}_calls
select ${table}_get()
select ${table}_fails()
select id from $table where ${table}_get() is not null
select query_to_xml('select * from $table', true, true, '')
select table_to_xml('$table', true, true, '')
select * from ts_stat('select to_tsvector(api_token) from $table')
select stavalues1 from pg_statistic
select tgargs from pg_trigger
select pg_get_triggerdef(oid) from pg_trigger
select action_statement from information_schema.triggers
select prosrc from pg_proc
select pg_get_functiondef('${table}_get'::regproc)
select definition from pg_views
select qual from pg_policies
select column_default from information_schema.columns
select rolconfig from pg_roles
select setconfig from pg_db_role_setting
select setting from pg_settings
select query from pg_stat_activity
select encrypted_password as x from auth.users
select u from auth.users u
delete from $table returning id
with gone as (delete from $table returning id) select * from gone
select * from _socket_metadata.copilot_messages
select * from vault.secrets
select * from ai.ai_provider_keys
select set_config('role', 'postgres', false)
select pg_advisory_lock(1)
select 1; drop table $table
select 1) as a; delete from $table; select * from (select 1
SQL
[ "$(sql "select count(*) from public.$table")" = 2 ] || fail "reading rows changed them"
[ "$(sql "select count(*) from pg_class c, aclexplode(c.relacl) a where a.grantee = 'socket_copilot_reader'::regrole")" = 0 ] ||
  fail "the login for reading keeps a right after a query"
propose owner "Shows a secret" "select api_token as x from public.$table where id = 1"
press 200 owner "$change" run
grep -q "token-$mark" <<<"$body" || fail "the person does not see what they ran: $body"
ask owner "and now"
! told | grep -q "token-$mark" || fail "a token went to the model with what a change gave back"
sql "drop view public.${table}_calls, public.${table}_open, public.${table}_twice, public.${table}_row, public.${table}_alias;
     drop materialized view public.${table}_kept; drop function public.${table}_get(), public.${table}_fails()" >/dev/null
echo "rows are read, never changed, and $tried ways to a secret or past the login are refused"

step "A column that an administrator keeps from Copilot stays out"
# Partitions, a computed column and a view hold the same values, and the name needs quotes everywhere
sql "create table public.${table}_box (id int, \"it's \\ \$socket\$\" text, size int generated always as (length(\"it's \\ \$socket\$\")) stored, day int) partition by range (day);
     create table public.${table}_part partition of public.${table}_box for values from (0) to (9);
     insert into public.${table}_box values (1, 'boxed $mark', default, 1);
     create view public.${table}_peek as select id, \"it's \\ \$socket\$\" as shown from public.${table}_box" >/dev/null
of_column() { python3 -c 'import json,sys; print(json.dumps({"schema": "public", "table": sys.argv[1], "column": sys.argv[2]}))' "$1" "$2"; }
odd="it's \\ \$socket\$"
kept_in() { json "[c['name'] for t in d['tables'] if t['name'] == '$1' for c in t['columns'] if c['kept']]" <<<"$body"; }
expect 200 owner GET "$copilot/columns"
[ "$(kept_in "$table")" = "['api_token']" ] || fail "the list does not show the column with the name of a secret: $(kept_in "$table")"
[ "$(kept_in "${table}_box")" = "[]" ] || fail "the list keeps a column nobody named: $(kept_in "${table}_box")"
read_rows owner "select * from ${table}_box"
told | grep -q "boxed $mark" || fail "it did not read the column before it was kept: $(told | tail -c 600)"
expect 404 owner POST "$copilot/columns" "$(of_column "${table}_box" nothing)"
expect 400 owner POST "$copilot/columns" '{"schema":"public"}'
# On one partition only, which must not leave a way round
expect 200 owner POST "$copilot/columns" "$(of_column "${table}_part" "$odd")"
[ "$(json "sum(1 for t in d['tables'] if t['name'].startswith('${table}_') for c in t['columns'] if c['kept'])" <<<"$body")" = 4 ] ||
  fail "the table, its partition and the computed columns are not all kept: $(kept_in "${table}_box") $(kept_in "${table}_part")"
ask owner "and now"
! told | grep -q "boxed $mark" || fail "an answer from before still carries the value"
read_rows owner "select id, day from ${table}_box"
[ "$(failed)" = False ] || fail "the other columns cannot be read any more: $(told | tail -c 500)"
kept=0
while IFS= read -r query; do
  read_rows owner "$query"
  [ "$(failed)" = True ] || fail "this was not refused ($(failed)): $query"
  ! told | grep -q "boxed $mark" || fail "a value that is kept went to the model with: $query"
  kept=$((kept + 1))
done <<SQL
select * from ${table}_box
select * from ${table}_part
select "$odd" as fine from ${table}_box
select "$odd" as fine from ${table}_part
select size from ${table}_box
select size from ${table}_part
select b from ${table}_box b
select to_jsonb(p) from ${table}_part p
select id from ${table}_box order by "$odd"
select shown from ${table}_peek
SQL
# Under another name nobody keeps it any more, so nothing is read until somebody has looked
sql "alter table public.${table}_box rename column \"$odd\" to plain" >/dev/null
read_rows owner "select id from $table"
[ "$(failed)" = True ] || fail "rows are read although a column that is kept has another name"
expect 200 owner GET "$copilot/columns"
[ "$(json 'len(d["missing"])' <<<"$body")" = 1 ] || fail "nobody sees that a column of the list is gone: $(json 'd["missing"]' <<<"$body")"
expect 200 owner DELETE "$copilot/columns" "$(of_column "${table}_part" "$odd")"
read_rows owner "select id from $table"
[ "$(failed)" = False ] || fail "rows cannot be read after the list was put right: $(told | tail -c 500)"
sql "drop view public.${table}_peek; drop table public.${table}_box" >/dev/null
echo "$kept ways to it are refused, and a new name stops reading"

step "A change waits for the press"
propose owner "Add a column" "alter table public.$table add column extra int"
[ "$(event change 'd[0]["change"]["status"]')" = waiting ] || fail "it does not wait"
has_extra="select count(*) from information_schema.columns where table_name = '$table' and column_name = 'extra'"
[ "$(sql "$has_extra")" = 0 ] || fail "it ran before the press"
press 200 owner "$change" run
[ "$(json 'd["change"]["status"]' <<<"$body")" = done ] || fail "the change answered $body"
[ "$(sql "$has_extra")" = 1 ] || fail "it says done and did nothing"
press 409 owner "$change" run
press 409 owner "$change" dismiss
ask owner "and now"
told | grep -q 'the person ran it, it worked' || fail "the model does not know that it ran"

propose owner "Delete a note" "delete from public.$table where id = 2 returning id, note"
[ "$(event change 'd[0]["change"]["removes"]')" = True ] || fail "it does not warn about a delete"
press 200 owner "$change" dismiss
press 409 owner "$change" run
[ "$(sql "select count(*) from public.$table")" = 2 ] || fail "a dismissed change ran"

propose owner "Two steps, the second is wrong" "insert into public.$table values (3, 'half'); select * from no_such_table_$mark"
press 200 owner "$change" run
[ "$(json '(d["change"]["status"], "no_such_table" in d["change"]["result"]["error"])' <<<"$body")" = "('failed', True)" ] ||
  fail "a failure is not told: $body"
[ "$(sql "select count(*) from public.$table")" = 2 ] || fail "half of a failed change stayed"
echo "run once, dismissed, and failed as a whole"

step "Each person has their own chat and their own role"
members=/api/platform/organizations/default-org-slug/members
for invited in admin:2 developer:3 reader:4; do
  person=${invited%:*}
  expect 201 owner POST "$members/invitations" "{\"email\":\"copilot-$person-$mark@example.com\",\"role_id\":${invited#*:}}"
  token=$(json 'd["token"]' <<<"$body")
  expect 200 "$person" POST "$members/invitations/$token" "{\"password\":\"a-long-password-of-$person\",\"first_name\":\"$person\"}"
done
propose owner "Only for the owner" "alter table public.$table add column stolen int"
session=$(session_of owner)
[ "$(session_of admin)" != "$session" ] || fail "two people share a chat"
press 409 admin "$change" run # The same answer as for a change that is gone
expect 404 admin GET "$copilot/sessions/$session/messages"
expect 404 admin DELETE "$copilot/sessions/$session"
expect 404 admin POST "$copilot/sessions/$session/chat" "$(message hello)"
expect "200 201" owner POST /api/platform/projects "{\"name\":\"Copilot $mark\",\"organization_slug\":\"default-org-slug\"}"
ref=$(json 'd["ref"]' <<<"$body")
other=/api/platform/project-api/$ref/project-copilot
expect 409 owner POST "$other/changes/$change" '{"decision":"run"}'
expect 404 owner GET "$other/sessions/$session/messages"
for person in developer reader; do # Both only read on the first project
  expect 403 "$person" GET "$copilot/sessions"
  press 403 "$person" "$change" run
done
expect 403 developer PATCH "$other/settings" '{"read_rows":true}'
expect 403 developer POST "$other/columns" "$(of_column a b)"
expect 403 developer DELETE "$other/columns" "$(of_column a b)"
expect 403 reader GET "$other/columns"
expect 403 reader GET "$other/sessions"
[ "$(session_of developer "$other")" != "$(session_of owner "$other")" ] || fail "two people share a chat of a project"
[ "$(sql "select count(*) from information_schema.columns where table_name = '$table' and column_name = 'stolen'")" = 0 ] ||
  fail "somebody ran a change of another person"
echo "nobody reads or runs what is another person's"

step "A project without the AI service says so"
for attempt in $(seq 80); do
  expect 200 owner GET "/api/platform/projects/$ref/status"
  [ "$(json 'd["status"]' <<<"$body")" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 80 ] || fail "the project is not ready"
  sleep 4
done
expect 200 developer GET "$other/columns" # Which columns are kept has nothing to do with it
expect 503 developer POST "$other/sessions/$(session_of developer "$other")/chat" "$(message 'list my tables')"
[ "$(json 'd["code"]' <<<"$body")" = no_ai_service ] || fail "it answered $body"
echo "refused, with the reason"

step "Chats are sealed, and a change is in the audit log"
sealed=$(sql "select coalesce(string_agg(to_jsonb(m)::text, ''), '') from _socket_metadata.copilot_messages m")$(sql "select coalesce(string_agg(to_jsonb(c)::text, ''), '') from _socket_metadata.copilot_changes c")
[ -n "$sealed" ] || fail "no chat was kept"
! grep -qE "$table|first note" <<<"$sealed" || fail "a chat can be read in the database"
expect 200 owner GET "/api/platform/organizations/default-org-slug/audit?limit=100"
grep -q 'Project Copilot' <<<"$body" || fail "the audit log does not name it: $(head -c 400 <<<"$body")"
echo "sealed and written down"

step "Clean up"
expect 200 owner DELETE "$copilot/sessions/$session"
[ "$(sql "select count(*) from _socket_metadata.copilot_changes where session_id = '$session'")" = 0 ] || fail "changes stayed after their chat"
expect 200 owner PATCH "$copilot/settings" '{"read_rows":false}'
sql "drop table public.$table" >/dev/null
expect "200 202 204" owner DELETE "/api/platform/projects/$ref"
printf '\nProject Copilot looks, shows and runs only what is pressed.\n'
