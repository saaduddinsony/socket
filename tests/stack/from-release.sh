#!/usr/bin/env bash
# Moves an install of the newest published release to this checkout, the way servers do it, and
# looks whether everything a person had is still there.
#
#   tests/stack/from-release.sh button      with the updater of the dashboard
#   tests/stack/from-release.sh redeploy    new files and `docker compose up`, as Dokploy and git do
#
# Run it in this checkout, with the new Studio image built as
# ghcr.io/saaduddinsony/powabase-studio:stack-test. The older release comes from the branch
# `stable`, with its published images. SOCKET_OLD_RELEASE=<git ref> takes another one.
# It starts a whole stack: for a throwaway machine only, NEVER on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this machine holds no real data." >&2; exit 1; }
way=${1:?button or redeploy}
new=$(cd "$(dirname "$0")/../.." && pwd)
old=$(mktemp -d)
base=${SOCKET_URL:-http://localhost:8000}
image=ghcr.io/saaduddinsony/powabase-studio
export SOCKET_JAR=$(mktemp)

step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
env_value() { sed -n "s/^$1=//p" "$old/.env" | tail -n 1; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }
studio() { curl -sS -m 60 -b "$SOCKET_JAR" -c "$SOCKET_JAR" -X "$1" ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"; }
sign_in() {
  studio POST /api/self-hosted/sign-in "$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
    "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")" >/dev/null
}
sql() { docker exec -i "$1" psql -X -U postgres -d postgres -qtAc "$2"; }
wait_healthy() {
  local bad attempt
  for attempt in $(seq 90); do
    bad=$(docker compose ps -a --format '{{.Service}} {{.State}} {{.ExitCode}} {{.Health}}' |
      awk '{ if ($2 == "exited" && $3 == 0) next; if ($2 != "running" || ($4 != "" && $4 != "healthy")) print }')
    [ -z "$bad" ] && return 0
    sleep 5
  done
  docker compose ps -a
  fail "not healthy after 7 minutes: $bad"
}

step "The published release $(git -C "$new" show "${SOCKET_OLD_RELEASE:-origin/stable}:version.txt"), $way, on $(uname -m)"
git -C "$new" archive "${SOCKET_OLD_RELEASE:-origin/stable}" | tar -x -C "$old" --exclude='frontend/*'
cd "$old"
cp .env.example .env
python3 gen-keys.py >/dev/null
# The new Studio image has no registry to come from
echo 'SOCKET_STUDIO_PULL=missing' >>.env
docker compose up -d --quiet-pull 2>&1 | tail -n 3
wait_healthy
sign_in

step "What a person has: a user, rows, a file, an agent, and a project of its own"
anon=$(env_value ANON_KEY)
service=$(env_value SERVICE_ROLE_KEY)
as_service=(-H "apikey: $service" -H "Authorization: Bearer $service")
curl -sSf -o /dev/null -X POST "${as_service[@]}" -H 'Content-Type: application/json' \
  -d '{"email":"kept@example.com","password":"a-long-password-1","email_confirm":true}' "$base/auth/v1/admin/users"
sql default-db "create table public.kept (id int primary key, body text); insert into public.kept select n, 'row ' || n from generate_series(1, 500) n;
  create function public.kept_count() returns bigint language sql security definer as 'select count(*) from public.kept'; notify pgrst, 'reload schema';"
curl -sSf -o /dev/null -X POST "${as_service[@]}" -H 'Content-Type: application/json' -d '{"id":"kept","name":"kept","public":false}' "$base/storage/v1/bucket"
head -c 200000 /dev/urandom >"$old/kept.bin"
curl -sSf -o /dev/null -X POST "${as_service[@]}" -H 'Content-Type: application/octet-stream' --data-binary "@$old/kept.bin" "$base/storage/v1/object/kept/a/kept.bin"
agent=$(curl -sSf -X POST "${as_service[@]}" -H 'Content-Type: application/json' -d '{"name":"kept"}' "$base/api/agents" | json "d['id']")
ai_before=$(sql default-db "select version_num from ai.alembic_version")
ref=$(studio POST /api/platform/projects '{"name":"Kept","organization_slug":"default-org-slug"}' | json "d['ref']")
for attempt in $(seq 60); do
  [ "$(studio GET "/api/platform/projects/$ref/status" | json "d.get('status')")" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 60 ] || fail "the project was not ready after 5 minutes"
  sleep 5
done
project_db=$(docker ps --format '{{.Names}}' | grep -E '^socket-.*-db$' | head -n 1)
postgres_version() { sql default-db "show server_version"; sql "$project_db" "show server_version"; }
postgres_before=$(postgres_version)
sql "$project_db" "create table public.kept (id int primary key); insert into public.kept select generate_series(1, 300)"
project_key=$(studio GET "/api/platform/projects/$ref/connection" | json "d['service_role_key']")
echo "agent $agent, AI tables at $ai_before, project $ref"

if [ "$way" = button ]; then
  SOCKET_RELEASE_SOURCE=$new SOCKET_RELEASE_IMAGE=$image:stack-test "$new/tests/stack/update.sh"
else
  step "New files, then docker compose up"
  git -C "$new" ls-files -z | grep -zv '^frontend/' | tar -C "$new" --null -T - -c | tar -x -C "$old"
  echo 'SOCKET_STUDIO_VERSION=stack-test' >>.env
  docker compose up -d --quiet-pull 2>&1 | tail -n 3
fi
wait_healthy

step "Everything is still there"
for attempt in $(seq 40); do sign_in && studio GET /api/platform/projects | grep -q "$ref" && break; sleep 3; done
[ "$(sql default-db 'select public.kept_count()')" = 500 ] || fail "rows are missing"
[ "$(sql default-db "select count(*) from auth.users where email = 'kept@example.com'")" = 1 ] || fail "the user is gone"
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "apikey: $anon" -H 'Content-Type: application/json' \
  -d '{"email":"kept@example.com","password":"a-long-password-1"}' "$base/auth/v1/token?grant_type=password")
[ "$code" = 200 ] || fail "the user cannot sign in any more: $code"
curl -sSf "${as_service[@]}" "$base/storage/v1/object/kept/a/kept.bin" | cmp - "$old/kept.bin" || fail "the file is not the same"
for attempt in $(seq 40); do
  code=$(curl -sS -o /dev/null -w '%{http_code}' "${as_service[@]}" "$base/api/agents/$agent")
  [ "$code" = 200 ] && break
  [ "$attempt" -lt 40 ] || fail "the agent answered $code"
  sleep 5
done
ai_after=$(sql default-db "select version_num from ai.alembic_version")
if [ "$ai_after" != "$ai_before" ]; then
  docker exec default-studio ls /app/backups/ai | grep -q -- "-from-$ai_before.dump$" || fail "the AI tables changed from $ai_before to $ai_after and were not saved first"
fi
[ "$(sql "$project_db" 'select count(*) from public.kept')" = 300 ] || fail "rows of the project are missing"
for attempt in $(seq 40); do
  rows=$(curl -sS -H "apikey: $project_key" -H "Authorization: Bearer $project_key" -H 'Prefer: count=exact' -o /dev/null -D - "$base/projects/$ref/rest/v1/kept?limit=1" | tr -d '\r' | sed -n 's/^[Cc]ontent-[Rr]ange: .*\///p')
  [ "$rows" = 300 ] && break
  [ "$attempt" -lt 40 ] || fail "the project's Data API counts '$rows' rows"
  sleep 3
done
# Only a person moves a database to another version of Postgres
[ "$(postgres_version)" = "$postgres_before" ] || fail "Postgres changed from $postgres_before to $(postgres_version)"
sql default-db "create table public.after_update (id int); drop table public.after_update"
echo "rows, user, file, agent and project are all there; AI tables $ai_before -> $ai_after"
printf '\nMoving a published release to this checkout works on %s (%s).\n' "$(uname -m)" "$way"
