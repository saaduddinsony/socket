#!/usr/bin/env bash
# Restores a Socket database backup.
#
#   ./restore-backup.sh                         list the backups on this server
#   ./restore-backup.sh socket-...-manual.dump  restore one of them
#   ./restore-backup.sh /path/to/file.dump      restore a downloaded backup
#
# The current database is not deleted. It is renamed, so a restore can be undone.
# Uploaded storage files are not part of a backup and are left as they are.
set -euo pipefail

DB=default-db
STUDIO=default-studio
BACKUP_DIR=/app/backups

fail() {
  echo "Error: $*" >&2
  exit 1
}

db_psql() { # database, then psql arguments
  local database=$1
  shift
  docker exec -i "$DB" psql -X -q -At -v ON_ERROR_STOP=1 -U supabase_admin -d "$database" "$@"
}

command -v docker >/dev/null || fail "docker is not installed."

if [ $# -eq 0 ]; then
  echo "Backups on this server:"
  docker exec "$STUDIO" sh -c "ls -1 $BACKUP_DIR | grep '\.dump\$'" || echo "  none"
  echo
  echo "Usage: $0 <backup name or file> [--yes]"
  exit 0
fi

backup=$1
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT

if [ -f "$backup" ]; then
  cp "$backup" "$work_dir/backup.dump"
else
  case $backup in */*) fail "File not found: $backup" ;; esac
  docker cp "$STUDIO:$BACKUP_DIR/$backup" "$work_dir/backup.dump" >/dev/null 2>&1 ||
    fail "No backup named $backup. Run $0 without arguments to list them."
fi

database=$(docker exec "$DB" printenv POSTGRES_DB)
old_database="${database}_before_$(date -u +%Y%m%d_%H%M%S)"

docker exec -i "$DB" sh -c 'umask 077; cat > /tmp/socket-restore.dump' <"$work_dir/backup.dump"
trap 'rm -rf "$work_dir"; docker exec "$DB" rm -f /tmp/socket-restore.dump /tmp/socket-restore.toc' EXIT
docker exec "$DB" pg_restore --list /tmp/socket-restore.dump >/dev/null ||
  fail "This is not a readable backup. Nothing was changed."

if [ "${2:-}" != --yes ]; then
  echo "This replaces the database '$database' with $backup."
  echo "Socket is offline until it finishes. The current database is kept as '$old_database'."
  read -r -p "Type 'restore' to continue: " answer
  [ "$answer" = restore ] || fail "Cancelled. Nothing was changed."
fi

# Everything in this stack that talks to the database. Only what runs now is
# stopped, and the same containers are started again at the end.
mapfile -t services < <(
  docker ps --format '{{.Names}}' |
    grep -E '^default-(project-api|project-worker|kong|studio|auth|rest|storage|meta|realtime)$' || true
)

start_services() {
  if [ ${#services[@]} -gt 0 ]; then docker start "${services[@]}" >/dev/null; fi
}

rename_database() { # from, to
  # Extensions such as pg_net reconnect by themselves, so block that first
  db_psql template1 <<SQL
alter database "$1" with allow_connections false;
select pg_terminate_backend(pid) from pg_stat_activity where datname = '$1' \g /dev/null
do \$\$ begin
  for attempt in 1..50 loop
    exit when not exists (select from pg_stat_activity where datname = '$1');
    perform pg_sleep(0.1);
    perform pg_stat_clear_snapshot();
  end loop;
end \$\$;
alter database "$1" rename to "$2";
alter database "$2" with allow_connections true;
SQL
}

undo() {
  echo "The restore failed. Putting the previous database back." >&2
  if db_psql template1 -c "select 1 from pg_database where datname = '$old_database'" | grep -q 1; then
    db_psql template1 -c "drop database if exists \"$database\" with (force)"
    rename_database "$old_database" "$database"
  else
    db_psql template1 -c "alter database \"$database\" with allow_connections true"
  fi
  start_services
  fail "The backup was not restored. The database is as it was."
}

echo "Stopping services..."
if [ ${#services[@]} -gt 0 ]; then docker stop "${services[@]}" >/dev/null; fi

echo "Restoring..."
(
  set -e
  rename_database "$database" "$old_database"
  owner=$(db_psql template1 -c "select datdba::regrole from pg_database where datname = '$old_database'")
  db_psql template1 -c "create database \"$database\" template template0 owner $owner"

  # Settings and permissions that belong to the database itself are not in the
  # dump. app.settings.jwt_secret is one of them, so take today's values.
  db_psql template1 <<SQL | db_psql template1
select case setrole when 0 then format('alter database %I', '$database')
         else format('alter role %s in database %I', setrole::regrole, '$database') end
       || format(' set %s = %L;', split_part(setting, '=', 1),
                 substr(setting, strpos(setting, '=') + 1))
from pg_db_role_setting, unnest(setconfig) setting
where setdatabase = (select oid from pg_database where datname = '$old_database');
select format('grant %s on database %I to %s;', privilege_type, '$database',
              case grantee when 0 then 'public' else grantee::regrole::text end)
from pg_database, aclexplode(datacl)
where datname = '$old_database';
SQL

  # pg_graphql creates graphql_public.graphql() through an event trigger, which a
  # restore adds last. Skip the grants on it and create the extension again after.
  docker exec -i "$DB" bash -o pipefail -s -- "$database" <<'SH'
set -eu
dump=/tmp/socket-restore.dump
toc=/tmp/socket-restore.toc
pg_restore --list $dump | grep -vE ' (ACL|FUNCTION) graphql_public FUNCTION graphql\(| (ACL|FUNCTION) graphql_public graphql\(| SCHEMA - public ' >$toc
{
  pg_restore --use-list=$toc --file=- $dump
  if grep -q ' EXTENSION - pg_graphql ' $toc; then
    echo 'drop extension pg_graphql; create extension pg_graphql with schema graphql;'
  fi
} | psql -X -q -At -v ON_ERROR_STOP=1 --single-transaction -o /dev/null -U supabase_admin -d "$1"
psql -X -q -c 'analyze' -U supabase_admin -d "$1"
SH
) || undo

# The background workers of pg_net and pg_cron still look at the old database
docker restart "$DB" >/dev/null
for _ in $(seq 60); do
  if docker exec "$DB" pg_isready -q -h localhost; then break; fi
  sleep 1
done
start_services
echo "Done. Socket now runs on $backup."
echo "The previous database is kept as '$old_database'. When you no longer need it:"
echo "  docker exec $DB psql -U supabase_admin -d template1 -c 'drop database \"$old_database\"'"
