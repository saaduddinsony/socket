#!/usr/bin/env bash
# Restores a Socket database backup.
#
#   ./restore-backup.sh                         list the backups on this server
#   ./restore-backup.sh socket-...-manual.dump  restore one of them
#   ./restore-backup.sh /path/to/file.dump      restore a downloaded backup
#
# These are about the default project. For a project with a stack of its own, add
# --project and the project's ID (Studio > Project Settings > General):
#
#   ./restore-backup.sh --project <id>                         list its backups
#   ./restore-backup.sh --project <id> socket-...-manual.dump  restore one of them
#
# Only that project is offline during its restore.
#
# The current database is not deleted. It is renamed, so a restore can be undone.
# Uploaded files and analytics tables that were deleted since a backup on this server come
# back too. Files are only ever added. With a downloaded backup the script restores the
# database only. The dashboard (Database > Backups) can also undo a restore and read
# backups from the off-server storage.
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
  docker exec -i -e PGOPTIONS='-c search_path=pg_catalog' "$DB" psql -X -q -At -v ON_ERROR_STOP=1 -U supabase_admin -d "$database" "$@"
}

command -v docker >/dev/null || fail "docker is not installed."

project=
confirmed=no
positional=()
while [ $# -gt 0 ]; do
  case $1 in
    --yes) confirmed=yes ;;
    --project)
      [ $# -ge 2 ] || fail "--project needs the project's ID."
      project=$2
      shift
      ;;
    --*) fail "Unknown option: $1" ;;
    *) positional+=("$1") ;;
  esac
  shift
done
set -- ${positional[@]+"${positional[@]}"}
[ $# -le 1 ] || fail "Give one backup name or file."

what=Socket
services_pattern='^default-(project-api|project-worker|kong|studio|auth|rest|storage|meta|realtime)$'
if [ -n "$project" ]; then
  # A project ID is lowercase letters, digits and hyphens. Nothing else may reach a query.
  [[ $project =~ ^[a-z][a-z0-9-]{2,39}$ ]] || fail "Not a project ID: $project"
  # The ID shown in Studio can be changed there. Containers and backups are named with the
  # project's internal ID, which never changes, so look that one up. Older IDs work too.
  if ! docker inspect "socket-$project-db" >/dev/null 2>&1; then
    internal=$(db_psql "$(docker exec "$DB" printenv POSTGRES_DB 2>/dev/null || echo postgres)" -c "select ref from _socket_metadata.projects
      where slug = '$project' or '$project' = any(previous_slugs) order by (slug = '$project') desc limit 1" \
      2>/dev/null </dev/null || true)
    if [ -n "$internal" ] && [ "$internal" != "$project" ]; then
      echo "Project $project is named $internal on this server."
      project=$internal
    fi
  fi
  # Only lowercase letters and digits may reach a container name.
  [[ $project =~ ^[a-z][a-z0-9]{3,39}$ ]] ||
    fail "No project with a stack of its own has the ID $project on this server."
  DB=socket-$project-db
  BACKUP_DIR=/app/backups/projects/$project
  what="Project $project"
  # The AI service of a project, when it is switched on, works on the same database.
  # Realtime is shared: its connections are closed below and it connects again by itself.
  services_pattern="^socket-$project-(auth|rest|storage|ai-api|ai-worker)\$"
  # A project placed on a joined server has only a stand-in container here
  if docker inspect "socket-$project-relay" >/dev/null 2>&1; then
    fail "Project $project runs on a joined server. This script restores only projects that run on this server. Nothing was changed."
  fi
  docker inspect "$DB" >/dev/null 2>&1 ||
    fail "No project with a stack of its own has the ID $project on this server."
  [ "$(docker inspect -f '{{.State.Running}}' "$DB")" = true ] ||
    fail "Project $project is paused. Resume it in Studio first."
fi

if [ $# -eq 0 ]; then
  echo "Backups on this server:"
  docker exec "$STUDIO" sh -c "ls -1 $BACKUP_DIR | grep '\.dump\$'" || echo "  none"
  echo
  echo "Usage: $0 [--project <id>] <backup name or file> [--yes]"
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
  # The files that belong to it. An older backup has no such list.
  docker cp "$STUDIO:$BACKUP_DIR/${backup%.dump}.files" "$work_dir/backup.files" >/dev/null 2>&1 || true
fi

database=$(docker exec "$DB" printenv POSTGRES_DB)
# After a move to another Postgres version from the dashboard, the default project's database
# runs in a container of its own and $DB passes connections on to it.
server=$DB
if [ -z "$project" ]; then
  moved=$(docker exec "$DB" sed -n 's/.*"host": *"\([a-z0-9-]*\)".*/\1/p' \
    /var/lib/postgresql/data/socket-moved-to 2>/dev/null || true)
  if [ -n "$moved" ]; then server=$moved; fi
fi
old_database="${database}_before_$(date -u +%Y%m%d_%H%M%S)"

# Backups are written by the pg_dump inside Studio, which is newer than the tools in
# the database container, so Studio's pg_restore turns the backup into SQL here, before
# anything is stopped.
[ "$(docker inspect -f '{{.State.Running}}' "$STUDIO" 2>/dev/null)" = true ] ||
  fail "The $STUDIO container has to be running to read the backup."
copy=/tmp/socket-restore-$$.dump
trap 'rm -rf "$work_dir"; docker exec "$STUDIO" rm -f "$copy"; docker exec "$DB" rm -f /tmp/socket-restore.sql' EXIT
docker exec -i "$STUDIO" sh -c "umask 077; cat > $copy" <"$work_dir/backup.dump"

# The same rules as a restore from the dashboard: which parts of a backup come last, what a
# newer Postgres needs, and which backups this database cannot read.
version=$(db_psql "$database" -c "select current_setting('server_version_num')::int / 10000" </dev/null)
db_psql "$database" -c 'select name from pg_available_extensions' </dev/null >"$work_dir/extensions"
docker exec -i -w /app/apps/studio "$STUDIO" \
  node provisioner/backup/restore-sql.mjs "$copy" "$version" \
  <"$work_dir/extensions" >"$work_dir/restore.sql" ||
  fail "This backup cannot be restored here. Nothing was changed."
[ -s "$work_dir/restore.sql" ] || fail "This is not a readable backup. Nothing was changed."
docker exec -i "$DB" sh -c 'umask 077; cat > /tmp/socket-restore.sql' <"$work_dir/restore.sql"

if [ "$confirmed" != yes ]; then
  echo "This replaces the database '$database' with $backup."
  echo "$what is offline until it finishes. The current database is kept as '$old_database'."
  if [ -z "$project" ]; then
    echo "Socket's list of projects is part of this database: a project created after this"
    echo "backup will be missing from Studio afterwards, although its containers keep running."
  fi
  read -r -p "Type 'restore' to continue: " answer
  [ "$answer" = restore ] || fail "Cancelled. Nothing was changed."
fi

# Everything in this stack that talks to the database. Only what runs now is
# stopped, and the same containers are started again at the end.
mapfile -t services < <(
  docker ps --format '{{.Names}}' |
    grep -E "$services_pattern" || true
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
# Every step is checked by hand: 'set -e' does not apply to commands before '||'.
restore_database() {
  rename_database "$database" "$old_database" || return 1
  owner=$(db_psql template1 -c "select datdba::regrole from pg_database where datname = '$old_database'") || return 1
  db_psql template1 -c "create database \"$database\" template template0 owner $owner" || return 1

  # The read-scope group and the net/cron group are cluster-global, and a 0.31.0 backup's grants name
  # them. The restore runs in one transaction that stops on the first error, so a grant to a role the
  # cluster lacks would abort the whole restore. Create either that is missing, with the attributes the
  # base image gives it. Memberships the image gives the read group are taken off: it reads by the
  # rights it is granted. This lets a
  # 0.31.0 backup restore on a cluster that does not yet have the net/cron group.
  # Kept in step with ENSURE_READ_GROUP in lib/api/self-hosted/read-scope-shared.ts.
  db_psql template1 <<SQL || return 1
DO \$socket_group\$ DECLARE broad name; BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_read_only_user')
    THEN CREATE ROLE supabase_read_only_user WITH LOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'socket_net_cron')
    THEN CREATE ROLE socket_net_cron WITH NOLOGIN; END IF;
  BEGIN EXECUTE 'GRANT socket_net_cron TO postgres WITH ADMIN OPTION';
  EXCEPTION WHEN OTHERS THEN NULL; END;
  FOR broad IN SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
    WHERE m.member = 'supabase_read_only_user'::regrole
  LOOP EXECUTE format('REVOKE %I FROM supabase_read_only_user', broad); END LOOP;
END \$socket_group\$;
SQL

  # Settings and permissions that belong to the database itself are not in the
  # dump. app.settings.jwt_secret is one of them, so take today's values.
  db_psql template1 <<SQL | db_psql template1 || return 1
select case setrole when 0 then format('alter database %I', '$database')
         else format('alter role %s in database %I', setrole::regrole, '$database') end
       -- PostgreSQL keeps the values of lists such as search_path quoted already
       || format(case when split_part(setting, '=', 1) in ('search_path', 'temp_tablespaces')
                        or split_part(setting, '=', 1) like '%_preload_libraries'
                      then ' set %s = %s;' else ' set %s = %L;' end,
                 split_part(setting, '=', 1), substr(setting, strpos(setting, '=') + 1))
from pg_db_role_setting, unnest(setconfig) setting
where setdatabase = (select oid from pg_database where datname = '$old_database');
select format('grant %s on database %I to %s;', privilege_type, '$database',
              case grantee when 0 then 'public' else grantee::regrole::text end)
from pg_database, aclexplode(datacl)
where datname = '$old_database';
SQL

  docker exec "$DB" psql -X -q -At -v ON_ERROR_STOP=1 --single-transaction -o /dev/null \
    -U supabase_admin -d "$database" -f /tmp/socket-restore.sql || return 1
  # A backup leaves out who owns the schema public. Without it the owner of the project could
  # not make tables there.
  public_owner=$(db_psql "$old_database" -c "select nspowner::regrole from pg_namespace where nspname = 'public'") || return 1
  [ -z "$public_owner" ] || db_psql "$database" -c "alter schema public owner to $public_owner" || return 1
  docker exec "$DB" psql -X -q -c 'analyze' -U supabase_admin -d "$database"
}
restore_database || undo

# The background workers of pg_net and pg_cron still look at the old database
docker restart "$server" >/dev/null
for _ in $(seq 60); do
  if docker exec "$DB" pg_isready -q -h localhost; then break; fi
  sleep 1
done
# A backup from before vector and analytics buckets lacks what Storage needs for them.
# The same statements as STORAGE_PREPARE_SQL in the project helper (spec.mjs).
for statement in \
  'CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions' \
  'GRANT USAGE ON SCHEMA extensions TO supabase_storage_admin' \
  'CREATE SCHEMA IF NOT EXISTS storage_vectors AUTHORIZATION supabase_storage_admin' \
  'CREATE SCHEMA IF NOT EXISTS storage_catalog AUTHORIZATION supabase_storage_admin'; do
  docker exec "$DB" psql -X -q -v ON_ERROR_STOP=1 -U supabase_admin -d "$database" \
    -c "set client_min_messages = warning; $statement" </dev/null ||
    echo "Storage may miss a kind of bucket: $statement failed." >&2
done
# The AI service changes tables of an older version only after this service has saved them, which
# Compose starts with an update alone. With tables of this version it ends at once.
if [ -z "$project" ] && docker inspect default-ai-backup >/dev/null 2>&1; then
  docker start -a default-ai-backup || echo "The AI tables were not saved. Run: docker compose up -d" >&2
fi
start_services

# Every backup keeps second names for the files it lists, in the storage volume. One that is
# missing where Storage looks for it gets its name back. '#analytics/' stands for the folder
# of analytics tables (storedFile in frontend/apps/studio/provisioner/backup/lib.mjs).
if [ -s "$work_dir/backup.files" ]; then
  docker exec -i -u 0 "${DB%-db}-storage" node -e '
    const fs = require("fs"), path = require("path"), env = process.env
    const root = env.FILE_STORAGE_BACKEND_PATH || "/var/lib/storage"
    const uploads = path.join(root, env.TENANT_ID || "stub", env.GLOBAL_S3_BUCKET || "stub")
    let back = 0, lost = 0
    for (const line of fs.readFileSync(0, "utf8").split("\n").filter(Boolean)) {
      const { p } = JSON.parse(line)
      const target = p.startsWith("#analytics/")
        ? path.join(root, "warehouse--table-s3", p.slice("#analytics/".length))
        : path.join(uploads, p)
      if (fs.existsSync(target)) continue
      const kept = path.join(root, ".socket-backups/files", p)
      if (!fs.existsSync(kept)) { lost++; continue }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.linkSync(kept, target)
      back++
    }
    console.log(`Files put back: ${back}.` + (lost ? ` Not kept any more: ${lost}.` : ""))
  ' <"$work_dir/backup.files" || echo "Deleted files could not be put back. The database is restored." >&2
fi
# Socket seals its own records in this database again. It does that when it sees this file.
if [ -z "$project" ]; then
  docker exec "$STUDIO" sh -c "date > $BACKUP_DIR/database-replaced" ||
    echo "Could not write $BACKUP_DIR/database-replaced in $STUDIO. Access tokens in this backup may need to be made again." >&2
fi
echo "Done. $what now runs on $backup."
echo "The previous database is kept as '$old_database'. When you no longer need it:"
echo "  docker exec $DB psql -U supabase_admin -d template1 -c 'drop database \"$old_database\"'"
