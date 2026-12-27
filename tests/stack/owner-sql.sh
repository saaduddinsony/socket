#!/usr/bin/env bash
# Checks that a person's SQL runs as the owner of the project's database: it can do what it can on
# Supabase, and it reaches neither the server nor the tables that Socket and its services keep.
#
#   tests/stack/owner-sql.sh <project ID> <its database container>     signed in with SOCKET_JAR
#
# check.sh runs it. It leaves a table, an event trigger, a publication and a scheduled job behind,
# to be in the backups that follow. With "kept" as a third word it only looks whether they are there.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] || { echo "For a throwaway install only." >&2; exit 1; }
ref=${1:?the project ID}
db=${2:?the database container}
base=${SOCKET_URL:-http://localhost:8000}
jar=${SOCKET_JAR:?the cookies of a signed-in session}
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }
studio() { curl -sS -b "$jar" -X "$1" ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"; }
as_json() { python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1]}))' "$1"; }
dashboard() { studio POST "/api/platform/pg-meta/$ref/query" "$(as_json "$1")"; }
admin() { docker exec -i "$db" psql -X -U supabase_admin -d postgres -qtAc "$1"; }

kept() {
  [ "$(admin "select string_agg(distinct pg_get_userbyid(owner), ',') from (
      select relowner as owner from pg_class where oid = 'owner_check.notes'::regclass
      union all select proowner from pg_proc where oid = 'owner_check.touch()'::regprocedure
      union all select evtowner from pg_event_trigger where evtname = 'owner_check_watch'
      union all select pubowner from pg_publication where pubname = 'owner_check_list') found")" = postgres ] ||
    fail "what the owner made does not belong to the owner"
  [ "$(admin "select count(*) from pg_event_trigger where evtname in ('owner_check_watch', 'socket_guard')")" = 2 ] ||
    fail "an event trigger is missing"
  # An app or a migration tool that signs in to the database itself, also right after a restore
  docker exec "$db" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -qtAc \
    "create table public.owner_check_direct (id int); drop table public.owner_check_direct" ||
    fail "the owner cannot make a table in public"
}
if [ "${3:-}" = kept ]; then kept; echo "the owner's tables, event triggers and publications are there"; exit 0; fi

# Twice on one server is fine
admin "drop schema if exists owner_check cascade; drop publication if exists owner_check_list; drop policy if exists owner_check_read on storage.objects" 2>/dev/null

made=$(studio POST /api/platform/profile/access-tokens '{"name":"owner check","access":"write"}')
token=$(json 'd["token"]' <<<"$made")
token_id=$(json 'd["id"]' <<<"$made")
trap 'studio DELETE "/api/platform/profile/access-tokens/$token_id" >/dev/null' EXIT
internal=default
if [ "$ref" != default ]; then internal=${db#socket-}; internal=${internal%-db}; fi
cli_ref=$(curl -sS -H "Authorization: Bearer $token" "$base/v1/projects" |
  REF="$internal" json 'next(p["ref"] for p in d if p["socket_ref"] == os.environ["REF"])')
prefix=/projects/$ref; [ "$ref" = default ] && prefix=
v1() { curl -sS -X POST -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -d "$(as_json "$1")" "$base/v1/projects/$cli_ref/database/query"; }
migration() { curl -sS -X POST -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -d "$(as_json "$1")" "$base/v1/projects/$cli_ref/database/migrations"; }
mcp() {
  curl -sS -X POST -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' "$base$prefix/mcp?read_only=false" \
    -d "$(python3 -c 'import json,sys; print(json.dumps({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"execute_sql","arguments":{"query":sys.argv[1]}}}))' "$1")"
}

who='select current_user || $$ $$ || rolsuper as who from pg_roles where rolname = current_user'
for way in dashboard v1 mcp; do
  answer=$($way "$who")
  grep -q 'postgres false' <<<"$answer" || fail "$way does not run SQL as the owner: ${answer:0:300}"
done

# What people do on Supabase
migration "
  create extension if not exists vector;
  create schema if not exists owner_check;
  create type owner_check.state as enum ('open', 'done');
  create table owner_check.notes (id bigserial primary key, owner uuid default auth.uid(), state owner_check.state default 'open', body text, embedding vector(3), at timestamptz default now());
  alter table owner_check.notes enable row level security;
  create policy own on owner_check.notes to authenticated using (owner = auth.uid());
  create policy owner_check_read on storage.objects for select to authenticated using (bucket_id = 'owner_check');
  create function owner_check.touch() returns trigger language plpgsql security definer set search_path = '' as \$\$ begin return new; end \$\$;
  create trigger touch before update on owner_check.notes for each row execute function owner_check.touch();
  create trigger owner_check_user after insert on auth.users for each row execute function owner_check.touch();
  create function owner_check.seen() returns event_trigger language plpgsql as \$\$ begin end \$\$;
  create event trigger owner_check_watch on ddl_command_end execute function owner_check.seen();
  create publication owner_check_list for table owner_check.notes;
  alter publication supabase_realtime add table owner_check.notes;
  insert into owner_check.notes (body) values ('one');" >/tmp/owner-check.$$
[ "$(cat /tmp/owner-check.$$)" = '{}' ] || fail "the migration answered $(cat /tmp/owner-check.$$)"
rm -f /tmp/owner-check.$$
works() { # statement
  local answer
  answer=$(v1 "$1")
  [ "${answer:0:1}" = '[' ] || fail "refused: $1: ${answer:0:300}"
}
works 'create extension if not exists pg_cron'
works 'create extension if not exists tablefunc schema extensions'
works 'drop extension tablefunc'
works 'create extension if not exists pgmq'
works "select pgmq.create('owner_check')"
works "select pgmq.send('owner_check', '{}')"
works "select pgmq.drop_queue('owner_check')"
works "select vault.create_secret('value', 'owner_check')"
works "delete from vault.secrets where name = 'owner_check'"
works "select net.http_get('http://127.0.0.1:1/')"
works "create role owner_check_role nologin"
works "grant select on owner_check.notes to owner_check_role"
works "revoke all on owner_check.notes from owner_check_role"
works "drop role owner_check_role"
works 'create publication owner_check_all for all tables'
works 'drop publication owner_check_all'
works "alter role anon set statement_timeout = '3s'"
works "update auth.users set updated_at = now() where false"
works "update storage.objects set updated_at = now() where false"
works "create table public.owner_check_api (id int); insert into public.owner_check_api values (7); notify pgrst, 'reload schema'"
echo "the owner makes tables, policies, triggers, extensions, queues, jobs, roles and publications"

# The Data API serves a new table as it did before
key=$(studio GET "/api/platform/projects/$ref/connection" 2>/dev/null | json "d['service_role_key']" 2>/dev/null || true)
[ -n "$key" ] || key=$(docker exec default-studio printenv SUPABASE_SERVICE_KEY)
for attempt in $(seq 20); do
  rows=$(curl -sS -H "apikey: $key" -H "Authorization: Bearer $key" "$base$prefix/rest/v1/owner_check_api" || true)
  [ "$rows" = '[{"id":7}]' ] && break
  [ "$attempt" -lt 20 ] || fail "the Data API answered $rows for a new table"
  sleep 1
done
works 'drop table public.owner_check_api'

refused() { # statement
  local answer
  answer=$(v1 "$1")
  grep -qE 'permission|must be (superuser|owner)|reserved|not possible|privilege|not allowed' <<<"$answer" || fail "not refused: $1: ${answer:0:300}"
}
refused 'alter role postgres superuser'
refused 'set role supabase_admin'
refused 'set session authorization supabase_admin'
refused 'grant supabase_admin to postgres'
refused 'grant pg_write_all_data to postgres'
refused 'grant pg_execute_server_program to postgres'
refused "copy (select 1) to program 'true'"
refused "select pg_read_file('/etc/hostname')"
refused "alter system set log_statement = 'none'"
refused "insert into cron.job (schedule, command, username) values ('* * * * *', 'select 1', 'supabase_admin')"
refused "select cron.schedule_in_database('owner_check', '* * * * *', 'select 1', 'postgres', 'supabase_admin')"
for table in cron.job_run_details net.http_request_queue net._http_response; do
  refused "create trigger owner_check before insert on $table for each row execute function owner_check.touch()"
done
refused 'drop event trigger socket_guard'
refused 'drop schema _socket_guard cascade'
if [ "$ref" = default ]; then
  tables=$(admin "select string_agg(relname, ' ') from pg_class where relnamespace = '_socket_metadata'::regnamespace and relkind = 'r'")
  [ "$(wc -w <<<"$tables")" -gt 10 ] || fail "Socket's tables were not found"
  for table in $tables; do
    refused "delete from _socket_metadata.$table"
    refused "create trigger owner_check before insert on _socket_metadata.$table for each row execute function owner_check.touch()"
  done
  refused 'create table _socket_metadata.owner_check (id int)'
  refused 'create table _realtime.owner_check (id int)'
  refused 'alter database postgres rename to owner_check'
fi
echo "it is no superuser, cannot become one, and cannot change what Socket and its services keep"

# A scheduled job runs as the owner too
works "select cron.schedule('owner check', '1 seconds', 'insert into owner_check.notes (body) select ''job of '' || current_user where not exists (select from owner_check.notes where body like ''job of%'')')"
for attempt in $(seq 30); do
  job=$(admin "select body from owner_check.notes where body like 'job of%' limit 1")
  [ -n "$job" ] && break
  sleep 1
done
[ "$job" = 'job of postgres' ] || fail "the scheduled job left '$job'"
works "select cron.unschedule('owner check')"
kept
echo "a scheduled job runs as the owner"
