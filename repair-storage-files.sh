#!/usr/bin/env bash
# Checks the uploaded files of a Socket project against the database, and repairs
# files that were copied without their extended attributes.
#
#   ./repair-storage-files.sh                  check the default project
#   ./repair-storage-files.sh --fix            check and repair it
#   ./repair-storage-files.sh --project <id>   a project with a stack of its own
#
# Storage keeps each file's content type and cache setting in extended attributes
# on the file. Copying the files with a tool that drops them (plain tar, scp, rsync
# without -X, most file managers) leaves files that are there but answer every
# download with "500 Internal Server Error". The database still knows both values,
# so --fix writes them back.
#
# It only adds attributes that are missing. It never changes a file's content,
# never deletes anything, and leaves attributes that exist as they are.
#
# To copy uploaded files so that this is not needed:
#   tar --xattrs --xattrs-include='user.*' -czf files.tgz -C <folder> .
#   rsync -aX <folder>/ <target>/
set -euo pipefail

DB=default-db
STORAGE=default-storage

fail() {
  echo "Error: $*" >&2
  exit 1
}

command -v docker >/dev/null || fail "docker is not installed."

fix=no
project=
while [ $# -gt 0 ]; do
  case $1 in
    --fix) fix=yes ;;
    --project)
      [ $# -ge 2 ] || fail "--project needs the project's ID."
      project=$2
      shift
      ;;
    -h | --help)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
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
  STORAGE=socket-$project-storage
fi

for container in "$DB" "$STORAGE"; do
  [ "$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null)" = true ] ||
    fail "The $container container is not running."
done

database=$(docker exec "$DB" printenv POSTGRES_DB)

# One JSON object per line, so that any file name survives the trip.
docker exec -i "$DB" psql -X -q -At -v ON_ERROR_STOP=1 -U supabase_admin -d "$database" -c "
  select json_build_object(
    'bucket', bucket_id,
    'name', name,
    'version', version,
    'type', coalesce(metadata->>'mimetype', 'application/octet-stream'),
    'cache', coalesce(metadata->>'cacheControl', 'no-cache'))
  from storage.objects
  where version is not null and metadata is not null" |
  docker exec -i -u 0 -e SOCKET_FIX="$fix" "$STORAGE" python3 -c '
import json, os, sys

root = os.path.join(
    os.environ.get("FILE_STORAGE_BACKEND_PATH") or "/var/lib/storage",
    os.environ.get("TENANT_ID") or "stub",
    os.environ.get("GLOBAL_S3_BUCKET") or "stub",
)
fix = os.environ.get("SOCKET_FIX") == "yes"
wanted = (("user.supabase.content-type", "type"), ("user.supabase.cache-control", "cache"))
fine = repaired = broken = missing = 0
missing_names = []

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    row = json.loads(line)
    path = os.path.join(root, row["bucket"], row["name"], row["version"])
    if not os.path.isfile(path):
        missing += 1
        if len(missing_names) < 20:
            missing_names.append(row["bucket"] + "/" + row["name"])
        continue
    have = set(os.listxattr(path))
    lacking = [(attr, row[key]) for attr, key in wanted if attr not in have]
    if not lacking:
        fine += 1
        continue
    if not fix:
        broken += 1
        continue
    for attr, value in lacking:
        os.setxattr(path, attr, value.encode())
    repaired += 1

print("Files in the database:", fine + repaired + broken + missing)
print("  fine:", fine)
if fix:
    print("  repaired:", repaired)
else:
    print("  without attributes (downloads fail):", broken)
print("  not on disk:", missing)
for name in missing_names:
    print("    " + name)
if missing > len(missing_names):
    print("    ... and", missing - len(missing_names), "more")
if broken:
    print("Run again with --fix to repair them.")
if missing:
    print("Files that are not on disk cannot be repaired. Copy them back from your file backup.")
sys.exit(1 if broken or missing else 0)
'
