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
# update an install of an older version to the files of a newer one.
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
docker tag "$image" "${image%:*}:$version"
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

step "Studio offers the release"
sign_in || fail "sign-in failed"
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
service=$(env_value SERVICE_ROLE_KEY)
code=$(curl -sS -o /dev/null -w '%{http_code}' -H "apikey: $service" -H "Authorization: Bearer $service" "$base/rest/v1/")
[ "$code" = 200 ] || fail "/rest/v1/ answered $code after the update"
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
