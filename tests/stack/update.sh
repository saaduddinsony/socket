#!/usr/bin/env bash
# Installs a release with the update button's own machinery, on whatever processor this
# machine has: Studio backs up, the provisioner starts the updater, the updater replaces
# the files and the Studio image and waits for the stack.
#
#   tests/stack/update.sh           in the folder with docker-compose.yml and .env,
#                                   on a stack that tests/stack/check.sh passed
#
# The "release" is this checkout under the number 99.0.0, served from this machine, with
# the Studio image that already runs under that tag. Nothing is downloaded from GitHub.
# SOCKET_RELEASE_SOURCE=<folder> builds the release from another checkout instead, to
# update an install of an older version to the files of a newer one, and SOCKET_RELEASE_IMAGE=
# <image> names the Studio image of that newer one.
# It replaces docker-compose.yml in place, so it is for a throwaway install only.
# NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
version=99.0.0
source=${SOCKET_RELEASE_SOURCE:-.}
port=8899
jar=$(mktemp)
work=$(mktemp -d)
server=
trap '[ -z "$server" ] || kill "$server" 2>/dev/null || true; rm -rf "$jar" "$work"' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
studio() {
  local method=$1 path=$2 body=${3:-}
  curl -sS -m 30 -b "$jar" -c "$jar" -X "$method" -w '\n%{http_code}' \
    ${body:+-H 'Content-Type: application/json' -d "$body"} "$base$path"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }
sign_in() {
  local login
  login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
    "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
  [ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ]
}
wait_healthy() {
  for attempt in $(seq 90); do
    bad=$(docker compose ps -a --format '{{.Service}} {{.State}} {{.ExitCode}} {{.Health}}' |
      awk '{ if ($2 == "exited" && $3 == 0) next; if ($2 != "running" || ($4 != "" && $4 != "healthy")) print }')
    [ -z "$bad" ] && return 0
    sleep 5
  done
  docker compose ps -a
  fail "not healthy after 7 minutes: $bad"
}

step "Machine: $(uname -m)"

step "Build release $version from this checkout and serve it from this machine"
image=$(docker inspect -f '{{.Config.Image}}' default-studio)
docker tag "${SOCKET_RELEASE_IMAGE:-$image}" "${image%:*}:$version"
python3 "$source/.github/scripts/build-release-bundle.py" "$version" "$work/v$version" \
  --url "https://github.com/saaduddinsony/socket/releases/tag/v$version" >/dev/null
mkdir -p "$work/latest"
cp "$work/v$version/socket-release.json" "$work/latest/"
gateway=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
python3 -m http.server "$port" --bind 0.0.0.0 --directory "$work" >/dev/null 2>&1 &
server=$!

step "Point this install at that release source"
sed -i '/^SOCKET_UPDATE_MIRROR=/d' .env
echo "SOCKET_UPDATE_MIRROR=http://$gateway:$port" >>.env
docker compose up -d --quiet-pull studio provisioner
wait_healthy
# The gateway may still hold the address of the Studio container that was replaced
docker compose restart kong >/dev/null
wait_healthy

step "A row that must still be there afterwards"
docker exec default-db psql -U postgres -qtAc \
  "create table if not exists public.update_check (id int primary key, note text);
   insert into public.update_check values (1, 'before the update') on conflict do nothing;"

step "An agent that must still be there afterwards"
service=$(env_value SERVICE_ROLE_KEY)
code=$(curl -sS -o "$work/agent.json" -w '%{http_code}' -X POST -H "apikey: $service" -H "Authorization: Bearer $service" \
  -H 'Content-Type: application/json' -d '{"name": "update check"}' "$base/api/agents")
[ "$code" = 201 ] || fail "creating an agent answered $code"
agent=$(json "d['id']" <"$work/agent.json")
tables_before=$(docker exec default-db psql -U postgres -qtAc "select version_num from ai.alembic_version")
echo "agent $agent, AI tables at $tables_before"

step "A file with an old version that must still be there afterwards"
storage() { # method, path, curl arguments
  local method=$1 path=$2
  shift 2
  curl -sS -X "$method" -H "apikey: $service" -H "Authorization: Bearer $service" "$@" "$base/storage/v1$path"
}
old_version() {
  docker exec default-db psql -U postgres -qtAc \
    "select version from storage.objects where bucket_id = 'update-check' and name = 'note.txt' and archived_at is not null order by archived_at limit 1"
}
storage POST /bucket -H 'Content-Type: application/json' -d '{"id":"update-check","name":"update-check","public":false}' >/dev/null
# A release from before Socket kept old versions says so
kept_versions=$(storage PUT /bucket/update-check -H 'Content-Type: application/json' -d '{"versioning_status":"ENABLED"}')
for text in first second; do
  storage POST /object/update-check/note.txt -H 'x-upsert: true' -H 'Content-Type: text/plain' --data-binary "$text" >/dev/null
done
if grep -q FeatureNotEnabled <<<"$kept_versions"; then
  kept_versions=
  echo "this release does not keep old versions yet"
else
  kept_versions=yes
  [ "$(storage GET "/object/update-check/note.txt?versionId=$(old_version)")" = first ] || fail "the old version was not kept"
fi

step "Studio offers the release"
sign_in || fail "sign-in failed"

step "A saved setting and an API key that must still work afterwards"
answer=$(studio PATCH /api/platform/projects/default/config/postgrest '{"max_rows":777}')
[ "$(status_of "$answer")" = 200 ] || fail "saving a Data API setting answered $(status_of "$answer"): $(body_of "$answer")"
answer=$(studio POST /api/v1/projects/default/api-keys "{\"type\":\"secret\",\"name\":\"update_check_$(date +%s)\"}")
[ "$(status_of "$answer")" = 201 ] || fail "making an API key answered $(status_of "$answer"): $(body_of "$answer")"
made=$(body_of "$answer" | json "d['api_key']")
with_made() { curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $made" -H "Authorization: Bearer $made" "$base/rest/v1/" || true; }
for attempt in $(seq 20); do
  [ "$(with_made)" = 200 ] && break
  [ "$attempt" -lt 20 ] || fail "the new API key answered $(with_made) before the update"
  sleep 2
done
step "A pooler that is on before the update"
answer=$(studio PATCH /api/platform/database/default/pooling '{"enabled":true,"settings":{}}')
[ "$(status_of "$answer")" = 200 ] || fail "turning the pooler on answered $(status_of "$answer"): $(body_of "$answer")"
[ -z "$(docker port socket-default-pooler)" ] || fail "the pooler publishes a port"

step "Studio still offers the release"
answer=$(studio GET '/api/self-hosted/updates?refresh=true')
[ "$(status_of "$answer")" = 200 ] || fail "update status answered $(status_of "$answer")"
offered=$(body_of "$answer" | json "(d.get('latest') or {}).get('version')")
[ "$offered" = "$version" ] || fail "expected $version on offer, got $offered: $(body_of "$answer" | json "d.get('checkError')")"
[ "$(body_of "$answer" | json "d['canInstall']")" = True ] ||
  fail "cannot install: $(body_of "$answer" | json "d.get('cannotInstallReason')")"

step "Install it"
answer=$(studio POST /api/self-hosted/updates "{\"version\":\"$version\",\"backup\":true}")
[ "$(status_of "$answer")" = 202 ] || fail "start answered $(status_of "$answer"): $(body_of "$answer")"

state=running
last=
for attempt in $(seq 120); do
  sleep 5
  # Studio is replaced during the update: no answer, or a sign-in that ended, is expected
  answer=$(studio GET /api/self-hosted/updates 2>/dev/null || true)
  if [ "$(status_of "$answer")" != 200 ]; then
    sign_in 2>/dev/null || true
    continue
  fi
  state=$(body_of "$answer" | json "d['job']['state']")
  now=$(body_of "$answer" | json "d['job'].get('step')")
  [ "$now" = "$last" ] || echo "$now"
  last=$now
  case $state in done | failed) break ;; esac
done
[ "$state" = done ] ||
  { docker logs default-updater 2>&1 | tail -n 40; fail "update ended as $state: $(body_of "$answer" | json "d['job'].get('error')")"; }

step "The new version runs and nothing was lost"
wait_healthy
for container in default-studio default-provisioner; do
  tag=$(docker inspect -f '{{.Config.Image}}' "$container")
  [ "${tag##*:}" = "$version" ] || fail "$container runs $tag"
done
[ "$(env_value SOCKET_STUDIO_VERSION)" = "$version" ] || fail ".env does not name $version"
note=$(docker exec default-db psql -U postgres -qtAc "select note from public.update_check where id = 1")
[ "$note" = "before the update" ] || fail "the row is gone"
[ "$(storage GET /object/update-check/note.txt)" = second ] || fail "the stored file changed"
[ -z "$kept_versions" ] || [ "$(storage GET "/object/update-check/note.txt?versionId=$(old_version)")" = first ] || fail "the old version of the file is gone"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $service" -H "Authorization: Bearer $service" "$base/rest/v1/")
[ "$code" = 200 ] || fail "/rest/v1/ answered $code after the update"
# An update keeps the networks a container had, so ask again after one
"$(dirname "$0")/internal-only.sh" default-db
sign_in || fail "sign-in failed after the update"
answer=$(studio GET /api/platform/projects/default/config/postgrest)
[ "$(body_of "$answer" | json "d['max_rows']")" = 777 ] || fail "the saved Data API setting is gone: $(body_of "$answer" | json "d['max_rows']")"
rows=$(docker exec default-db psql -U postgres -qtAc \
  "select count(*) from pg_db_role_setting s join pg_roles r on r.oid = s.setrole, unnest(s.setconfig) c where r.rolname = 'authenticator' and c = 'pgrst.db_max_rows=777'")
[ "$rows" = 1 ] || fail "the Data API no longer has the saved setting"
for attempt in $(seq 30); do
  [ "$(with_made)" = 200 ] && break
  [ "$attempt" -lt 30 ] || fail "the API key made before the update answered $(with_made)"
  sleep 2
done
echo "the row, the saved setting and the API key made before the update are all there"
# The pooler moves to the new version by itself, and an update opens no port
for attempt in $(seq 30); do
  [ "$(docker inspect -f '{{.Image}}' socket-default-pooler 2>/dev/null)" = "$(docker inspect -f '{{.Image}}' default-provisioner)" ] && break
  [ "$attempt" -lt 30 ] || fail "the pooler still runs the old image"
  sleep 3
done
[ -z "$(docker port socket-default-pooler)" ] || fail "the update opened a pooler port"
# It was replaced a moment ago, so the first tries may meet the one that is going away
for attempt in $(seq 12); do
  got=$(docker exec -e PGPASSWORD="$(env_value POSTGRES_PASSWORD)" default-db \
    psql "host=socket-default-pooler port=6543 user=postgres dbname=postgres connect_timeout=5" -qtAc 'select 1') && break
  [ "$attempt" -lt 12 ] || { docker logs --tail 20 socket-default-pooler >&2; fail "no answer through the pooler after the update"; }
  sleep 3
done
[ "$got" = 1 ] || fail "the pooler answered '$got' after the update"
echo "the pooler answered at try $attempt"
echo "the pooler runs the new version, with no port published"
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $service" -H "Authorization: Bearer $service" "$base/api/agents/$agent")
[ "$code" = 200 ] || fail "the agent answered $code after the update"
tables_after=$(docker exec default-db psql -U postgres -qtAc "select version_num from ai.alembic_version")
if [ "$tables_after" != "$tables_before" ]; then
  # The AI tables changed, so they must have been saved first
  saved=$(docker exec default-studio sh -c "ls /app/backups/ai 2>/dev/null | grep -c -- '-from-$tables_before.dump$'" || true)
  [ "${saved:-0}" -ge 1 ] || fail "the AI tables went from $tables_before to $tables_after without a backup in ai/"
  echo "AI tables $tables_before -> $tables_after, saved first"
else
  echo "AI tables stayed at $tables_after"
fi

printf '\nUpdate with the button works on %s.\n' "$(uname -m)"
