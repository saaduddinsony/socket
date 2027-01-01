#!/usr/bin/env bash
# Lists what a project's API can reach without a rule of yours in between. It changes nothing.
#
#   bash list-open-to-api.sh                  the default project
#   bash list-open-to-api.sh --project <id>   a project with a stack of its own
#
# Each line comes with the statement that closes it, in fix_sql. Much of this can be meant to
# be open, so read the list and run only what you want closed.
#
#   1. Functions that run with their owner's rights (SECURITY DEFINER) and that visitors or
#      signed-in users may call. Trigger functions and those of extensions are left out.
#   2. Tables with row-level security off, and materialized views and foreign tables, which
#      have none.
#   3. Views that read with their owner's rights, past the rules of the tables behind them.
#
# api_served says whether the API serves the schema. The list knows public and graphql_public;
# a schema you serve besides those is listed as not served.
set -euo pipefail

fail() {
  echo "Error: $*" >&2
  exit 1
}

DB=default-db
project=
while [ $# -gt 0 ]; do
  case $1 in
    --project)
      [ $# -ge 2 ] || fail "--project needs the project's ID."
      project=$2
      shift
      ;;
    -h | --help)
      sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) fail "Unknown option: $1" ;;
  esac
  shift
done

if [ -n "$project" ]; then
  # A project ID is lowercase letters and digits. Nothing else may reach a container name.
  [[ $project =~ ^[a-z][a-z0-9]{3,39}$ ]] || fail "Not a project ID: $project"
  DB=socket-$project-db
fi
[ "$(docker inspect -f '{{.State.Running}}' "$DB" 2>/dev/null)" = true ] ||
  fail "The $DB container is not running."

database=$(docker exec "$DB" printenv POSTGRES_DB)
docker exec -i "$DB" psql -X -q -x -P pager=off -v ON_ERROR_STOP=1 -U supabase_admin -d "$database" <<'SQL'
set default_transaction_read_only = on;
with exposed(nspname) as (
  values ('public'), ('graphql_public')  -- add this project's other API-served schemas here
),
api_schema as (
  select n.oid, n.nspname
  from pg_namespace n
  where n.nspname not like 'pg\_%'
    and n.nspname not in (
      'information_schema', 'net', 'cron', 'vault', 'pgsodium', 'pgsodium_masks',
      'supabase_functions', 'supabase_migrations', 'storage', 'storage_catalog', 'storage_vectors',
      'graphql', 'extensions', 'realtime', '_realtime', '_analytics', '_supavisor', 'pgbouncer',
      'auth', 'ai', '_socket_metadata', '_socket_auth', '_socket_guard'
    )
)
select finding, object, api_served, fix_sql from (
  -- 1. SECURITY DEFINER routines (functions and procedures) the API can call (directly, or via PUBLIC)
  select
    'security definer routine open to the API' as finding,
    s.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as object,
    (exists (select 1 from exposed e where e.nspname = s.nspname)) as api_served,
    format('REVOKE EXECUTE ON ROUTINE %I.%I(%s) FROM PUBLIC, anon, authenticated; ', s.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
      || format('GRANT EXECUTE ON ROUTINE %I.%I(%s) TO service_role;', s.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) as fix_sql,
    1 as ord
  from pg_proc p
  join api_schema s on s.oid = p.pronamespace
  where p.prosecdef
    and p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
    and (has_function_privilege('anon', p.oid, 'EXECUTE')
         or has_function_privilege('authenticated', p.oid, 'EXECUTE'))
  union all
  -- 2. tables the API can reach with row-level security off
  select
    'table open to the API with row-level security off',
    s.nspname || '.' || c.relname,
    (exists (select 1 from exposed e where e.nspname = s.nspname)),
    format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY;', s.nspname, c.relname)
      || ' -- or: ' || format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC, anon, authenticated;', s.nspname, c.relname),
    2
  from pg_class c
  join api_schema s on s.oid = c.relnamespace
  where c.relkind in ('r', 'p')
    and not c.relrowsecurity
    and (has_table_privilege('anon', c.oid, 'SELECT') or has_table_privilege('anon', c.oid, 'INSERT')
         or has_table_privilege('anon', c.oid, 'UPDATE') or has_table_privilege('anon', c.oid, 'DELETE')
         or has_table_privilege('authenticated', c.oid, 'SELECT') or has_table_privilege('authenticated', c.oid, 'INSERT')
         or has_table_privilege('authenticated', c.oid, 'UPDATE') or has_table_privilege('authenticated', c.oid, 'DELETE'))
  union all
  -- 2b. materialized views and foreign tables. Neither has row-level security, so their rights decide
  select
    case c.relkind when 'm' then 'materialized view' else 'foreign table' end || ' open to the API',
    s.nspname || '.' || c.relname,
    (exists (select 1 from exposed e where e.nspname = s.nspname)),
    format('REVOKE ALL ON %I.%I FROM PUBLIC, anon, authenticated;', s.nspname, c.relname),
    2
  from pg_class c
  join api_schema s on s.oid = c.relnamespace
  where c.relkind in ('m', 'f')
    and (has_table_privilege('anon', c.oid, 'SELECT') or has_table_privilege('anon', c.oid, 'INSERT')
         or has_table_privilege('anon', c.oid, 'UPDATE') or has_table_privilege('anon', c.oid, 'DELETE')
         or has_table_privilege('authenticated', c.oid, 'SELECT') or has_table_privilege('authenticated', c.oid, 'INSERT')
         or has_table_privilege('authenticated', c.oid, 'UPDATE') or has_table_privilege('authenticated', c.oid, 'DELETE'))
  union all
  -- 3. owner's-rights views (not security_invoker) the API can read
  select
    'owner-rights view readable by the API',
    s.nspname || '.' || c.relname,
    (exists (select 1 from exposed e where e.nspname = s.nspname)),
    format('ALTER VIEW %I.%I SET (security_invoker = true);', s.nspname, c.relname)
      || ' -- or: ' || format('REVOKE ALL ON %I.%I FROM PUBLIC, anon, authenticated;', s.nspname, c.relname),
    3
  from pg_class c
  join api_schema s on s.oid = c.relnamespace
  where c.relkind = 'v'
    and not coalesce((select option_value from pg_options_to_table(c.reloptions)
                      where option_name = 'security_invoker')::boolean, false)
    and (has_table_privilege('anon', c.oid, 'SELECT') or has_table_privilege('authenticated', c.oid, 'SELECT'))
) findings
order by ord, api_served desc, object;
SQL
