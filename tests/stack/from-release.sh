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
# A workflow code block written before the code-runner move. After the update it must be kept on the
# old in-process way (marked socket_legacy by migration 0035), or its first run would go to the
# networkless runner and fail.
wf_code=$(sql default-db "insert into ai.workflows (id, name) values (gen_random_uuid(), 'Kept code') returning id")
# Block ids are uuids in the schema (migration 0007), so mint one and keep it for the check below.
calc_block=$(sql default-db "select gen_random_uuid()")
sql default-db "insert into ai.workflow_blocks (id, workflow_id, type, name, config, enabled) values ('$calc_block', '$wf_code', 'code', 'calc', '{\"code\": \"output = 21 * 2\"}', true)" >/dev/null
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
project_anon=$(studio GET "/api/platform/projects/$ref/connection" | json "d['anon_key']")
# Its own AI service, so a restore is tried with that too
own_ai() { curl -sS -H "apikey: $project_key" -H "Authorization: Bearer $project_key" -H 'Content-Type: application/json' "$@"; }
own_ai_answers() { # when, path
  local attempt code
  for attempt in $(seq 60); do
    code=$(own_ai -o /dev/null -w '%{http_code}' "$base/projects/$ref/api/$2")
    [ "$code" = 200 ] && return 0
    sleep 5
  done
  fail "the AI service of the project answered $code $1"
}
studio PATCH "/api/platform/projects/$ref/services" '{"services":{"ai":true}}' >/dev/null
own_ai_answers "when it was switched on" agents
own_agent=$(own_ai -f -X POST -d '{"name":"kept too"}' "$base/projects/$ref/api/agents" | json "d['id']")
echo "agent $agent, AI tables at $ai_before, project $ref with agent $own_agent"

step "A person stays signed in, the dashboard stays open, and a backup is made of all of it"
curl -sSf -X POST -H "apikey: $anon" -H 'Content-Type: application/json' \
  -d '{"email":"kept@example.com","password":"a-long-password-1"}' "$base/auth/v1/token?grant_type=password" >"$old/session"
token=$(json "d['access_token']" <"$old/session")
refresh=$(json "d['refresh_token']" <"$old/session")
link=$(curl -sSf "${as_service[@]}" -H 'Content-Type: application/json' -d '{"expiresIn":36000}' "$base/storage/v1/object/sign/kept/a/kept.bin" | json "d['signedURL']")
cp "$SOCKET_JAR" "$old/jar"
sql default-db "create table public.moment (body text); insert into public.moment values ('at the backup'); notify pgrst, 'reload schema'"
last_job() { # project: prints what its last backup or restore came to
  studio GET "/api/platform/database/$1/backups" 2>/dev/null |
    json "'running' if d['socket']['running'] else (d['socket']['job']['type'] + ' ' + d['socket']['job']['state'])" 2>/dev/null || true
}
make_backup() { # project: prints the name of a new backup
  local known attempt name asked
  known=$(studio GET "/api/platform/database/$1/backups" | json "' '.join(b['name'] for b in d['socket']['backups'])")
  # Another one, such as the first automatic one, may still be putting its things away
  for attempt in $(seq 30); do
    asked=$(studio POST "/api/platform/database/$1/backups")
    grep -qi 'already\|busy\|running' <<<"$asked" || break
    sleep 2
  done
  for attempt in $(seq 90); do
    name=$(studio GET "/api/platform/database/$1/backups" |
      KNOWN="$known" json "'' if d['socket']['running'] else next((b['name'] for b in d['socket']['backups'] if b['name'] not in os.environ['KNOWN'].split()), '')")
    [ -n "$name" ] && echo "$name" && return 0
    sleep 2
  done
  echo "the last request for a backup of $1 was answered with: $(head -c 400 <<<"$asked")" >&2
  return 1
}
restore_backup() { # project, backup
  local attempt state
  studio POST "/api/platform/database/$1/backups/restore" "{\"name\":\"$2\",\"confirm\":\"$1\"}" >/dev/null
  for attempt in $(seq 100); do
    sign_in || true
    state=$(last_job "$1")
    case "$state" in
      "restore done") return 0 ;;
      "restore failed") fail "the restore failed: $(studio GET "/api/platform/database/$1/backups" | json "d['socket']['job'].get('error')")" ;;
    esac
    sleep 3
  done
  fail "the restore ended with: $state"
}
backup=$(make_backup default) || fail "no backup after three minutes"
own_backup=$(make_backup "$ref") || fail "no backup of the project after three minutes"
sql default-db "update public.moment set body = 'after the backup'"

# What a request answers: services can still be starting, so it gets two minutes
answers() { # wanted, what it is, curl arguments
  local wanted=$1 what=$2 code attempt
  shift 2
  for attempt in $(seq 40); do
    code=$(curl -sS -m 20 -o /dev/null -w '%{http_code}' "$@" || true)
    [ "$code" = "$wanted" ] && { echo "$what: $code"; return 0; }
    sleep 3
  done
  fail "$when: $what answers $code, not $wanted"
}
# The code runner, switched on by a person before the update, runs a program of an agent
runs_programs() { # when, image
  local attempt got
  for attempt in $(seq 60); do
    got=$(docker exec default-project-api python -c '
from agentic_project_service.services import code_runner
print(code_runner.run_program("python", "print(6 * 7)", [], 20)["stdout"].strip())' 2>/dev/null || true)
    [ "$got" = 42 ] && [ "$(docker inspect -f '{{.Config.Image}}' socket-default-code-runner)" = "$2" ] &&
      { echo "the code runner $1: $2"; return 0; }
    sleep 3
  done
  fail "$1: the code runner answers '$got' and is $(docker inspect -f '{{.Config.Image}} {{.State.Status}}' socket-default-code-runner), not $2"
}
runner_of() { sed -n "s/^export const CODE_RUNNER_IMAGE = '\(.*\)'/\1/p"; }
studio PATCH /api/platform/projects/default/code-runner '{"enabled":true}' >/dev/null
runs_programs "before" "$(git -C "$new" show "${SOCKET_OLD_RELEASE:-origin/stable}:frontend/apps/studio/provisioner/code-runner.mjs" | runner_of)"

nobody=$(python3 -c 'import jwt,time; print(jwt.encode({"role":"service_role","exp":int(time.time())+36000}, "a-made-up-secret-0123456789-0123456789", algorithm="HS256"))')
still_works() { # when
  when=$1
  answers 200 "the anon key at the Data API" -H "apikey: $anon" "$base/rest/v1/kept?limit=1"
  answers 200 "the anon key at Auth" -H "apikey: $anon" "$base/auth/v1/settings"
  answers 202 "the anon key at Realtime" -X POST -H "apikey: $anon" -H 'Content-Type: application/json' \
    -d '{"messages":[{"topic":"kept","event":"kept","payload":{}}]}' "$base/realtime/v1/api/broadcast"
  answers 200 "the service key at the Data API" "${as_service[@]}" "$base/rest/v1/kept?limit=1"
  answers 200 "the service key at Storage" "${as_service[@]}" "$base/storage/v1/bucket/kept"
  answers 200 "the service key at the AI service" "${as_service[@]}" "$base/api/agents/$agent"
  answers 200 "the token of the person at Auth" -H "apikey: $anon" -H "Authorization: Bearer $token" "$base/auth/v1/user"
  answers 200 "the token of the person at the Data API" -H "apikey: $anon" -H "Authorization: Bearer $token" "$base/rest/v1/kept?limit=1"
  answers 200 "the link to a file" "$base/storage/v1$link"
  answers 200 "the anon key of the other project" -H "apikey: $project_anon" "$base/projects/$ref/rest/v1/kept?limit=1"
  answers 401 "a token of nobody" -H "apikey: $nobody" -H "Authorization: Bearer $nobody" "$base/rest/v1/kept?limit=1"
  answers 200 "signing in to the dashboard" -X POST -H 'Content-Type: application/json' -d "$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
    "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")" "$base/api/self-hosted/sign-in"
  sign_in
  studio GET /api/platform/projects | grep -q "$ref" || fail "$when: the dashboard does not list the project"
}
still_works "before"
answers 200 "the session of the dashboard" -b "$old/jar" "$base/api/platform/projects"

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
# A code block from before migration 0035 is kept on the old way, so an unattended workflow does not
# break. One that was made since runs in the code runner, and no update may put it on the old way.
kept_old=true
[[ "$ai_before" < 0035 ]] || kept_old=
[ "$(sql default-db "select config->>'socket_legacy' from ai.workflow_blocks where workflow_id = '$wf_code' and id = '$calc_block'")" = "$kept_old" ] ||
  fail "the code block from before the update should have '$kept_old' as its mark of the old way"
echo "rows, user, file, agent, project and the pre-move code block are all there; AI tables $ai_before -> $ai_after"

step "Every key, token and login from before works after the update"
still_works "after the update"
runs_programs "after the update" "$(runner_of <"$new/frontend/apps/studio/provisioner/code-runner.mjs")"
answers 200 "the session of the dashboard from before" -b "$old/jar" "$base/api/platform/projects"

step "And after a redeploy that makes every container again"
docker compose up -d --force-recreate 2>&1 | tail -n 3
wait_healthy
still_works "after the redeploy"
answers 200 "the session of the dashboard from before" -b "$old/jar" "$base/api/platform/projects"

step "And after a restore of the backup from before the update"
[ "$(sql default-db 'select body from public.moment')" = "after the backup" ] || fail "a row changed by itself"
# The update let the AI service change its tables for 15 minutes. A person restores later than that.
# The time is worked out here: the tools in the database images read different words.
hour_ago=$(($(date +%s) - 3600))
ages=$(docker run --rm --volumes-from default-ai-backup --entrypoint sh "$(docker inspect -f '{{.Config.Image}}' default-db)" \
  -c 'for file in /gate/from-*; do [ ! -e "$file" ] || { touch -d "@$1" "$file" && stat -c %Y "$file"; }; done' sh "$hour_ago")
# There is no mark when both releases have the same AI tables
[ -n "$ages" ] || [ "$ai_after" = "$ai_before" ] || fail "the update left no mark of its time, so a late restore was not tried"
[ -z "$ages" ] || [ -z "$(grep -vx "$hour_ago" <<<"$ages")" ] || fail "the mark of the update is not an hour old: $ages, expected $hour_ago"
restore_backup default "$backup"
[ "$(sql default-db 'select body from public.moment')" = "at the backup" ] || fail "the restore did not bring the row back"
[ "$(sql default-db 'select public.kept_count()')" = 500 ] || fail "rows are missing after the restore"
still_works "after the restore"
curl -sSf "${as_service[@]}" "$base/storage/v1/object/kept/a/kept.bin" | cmp - "$old/kept.bin" || fail "the file is not the same after the restore"
answers 200 "the person renews the session" -X POST -H "apikey: $anon" -H 'Content-Type: application/json' \
  -d "{\"refresh_token\":\"$refresh\"}" "$base/auth/v1/token?grant_type=refresh_token"
ai_restored=$(sql default-db "select version_num from ai.alembic_version")
[ "$ai_restored" = "$ai_after" ] || fail "the restored AI tables are at $ai_restored, this version has $ai_after"
answers 200 "the agent from before" "${as_service[@]}" "$base/api/agents/$agent"

step "The same for the project, with its AI service updated first"
studio POST "/api/platform/projects/$ref/services" '{"action":"update"}' >/dev/null
for attempt in $(seq 60); do
  [ "$(sql "$project_db" "select version_num from ai.alembic_version")" = "$ai_after" ] && break
  [ "$attempt" -lt 60 ] || fail "the AI tables of the project did not reach $ai_after"
  sleep 5
done
own_ai_answers "after its update" "agents/$own_agent"
sql "$project_db" "delete from public.kept where id > 100"
restore_backup "$ref" "$own_backup"
[ "$(sql "$project_db" 'select count(*) from public.kept')" = 300 ] || fail "the restore did not bring the project's rows back"
own_ai_answers "after the restore" "agents/$own_agent"
ai_restored=$(sql "$project_db" "select version_num from ai.alembic_version")
[ "$ai_restored" = "$ai_after" ] || fail "the restored AI tables of the project are at $ai_restored, this version has $ai_after"

docker compose up -d --force-recreate 2>&1 | tail -n 3
wait_healthy
still_works "after the restore and another redeploy"
printf '\nMoving a published release to this checkout works on %s (%s).\n' "$(uname -m)" "$way"
