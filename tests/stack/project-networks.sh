#!/usr/bin/env bash
# Networks of their own for projects, and uploads from a page on another address, on a running
# server:
#
#   - a server that says nothing about networks makes none of these, and keeps its firewall;
#   - a browser may send every header that storage-js sends, in the first project and another;
#   - with SOCKET_PROJECT_NETWORKS=own two projects move over while they run and keep their rows,
#     and SQL in one reaches the other neither by name nor by address;
#   - that is so too when the helper was stopped while a project was on both networks, and the
#     operator API says for each project how it is;
#   - a paused project starts after `docker compose down` and `up`, and the gateway finds both;
#   - a project that is deleted takes its networks along.
#
#   tests/stack/project-networks.sh     in the folder with docker-compose.yml and .env
#
# It makes two projects, restarts the stack and puts the setting back. Throwaway installs only.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
work=$(mktemp -d)
jar=$work/jar
made=()
changed=
token=
trap 'cleanup' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
fail() { echo "FAILED: $*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
studio() {
  local method=$1 path=$2 body=${3:-}
  curl -sS -m 250 -b "$jar" -c "$jar" -X "$method" ${body:+-H 'Content-Type: application/json' -d "$body"} "$base$path"
}
sign_in() {
  studio POST /api/self-hosted/sign-in "$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
    "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")" >/dev/null
}
wait_for() {
  local what=$1 i; shift
  for i in $(seq 100); do "$@" >/dev/null 2>&1 && return 0; sleep 3; done
  fail "$what"
}
setting() {
  sed -i '/^SOCKET_PROJECT_NETWORKS=/d' .env
  echo "SOCKET_PROJECT_NETWORKS=$1" >>.env
}
cleanup() {
  local code=$? id
  docker start default-provisioner >/dev/null 2>&1 || true
  for id in "${made[@]}"; do studio DELETE "/api/platform/projects/$id" >/dev/null 2>&1 || true; done
  if [ -n "$changed" ]; then
    setting ''
    [ -z "$token" ] || sed -i '/^SOCKET_OPERATOR_TOKEN=/d' .env
    docker compose up -d >/dev/null 2>&1 || true
    # Whatever comes next finds every service at work
    for _ in $(seq 60); do
      sleep 3
      [ -z "$(docker ps --filter health=starting --filter health=unhealthy -q)" ] &&
        curl -sf -m 5 -o /dev/null "$base/api/get-utc-time" &&
        curl -sf -m 5 -o /dev/null -H "apikey: $(env_value ANON_KEY)" "$base/auth/v1/health" && break
    done
  fi
  rm -rf "$work"
  exit "$code"
}

state_of() { studio GET "/api/platform/projects/$1" | json "d['status']"; }
is() { [ "$(state_of "$1")" = "$2" ]; }
inside() { docker exec "socket-$1-db" psql -v ON_ERROR_STOP=1 -U "${3:-postgres}" -d postgres -Atc "$2"; }
networks_of() { docker inspect "$1" --format '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}'; }
labelled() { docker network ls -q --filter label=socket.project | wc -l; }
answers() { [ "$(curl -s -m 10 -H "apikey: ${keys[$1]}" "$base/projects/$1/rest/v1/apart?select=who")" = "[{\"who\":\"$1\"}]" ]; }

declare -A keys inner
make() {
  local answer id
  answer=$(studio POST /api/platform/projects "{\"name\":\"$1\",\"organization_slug\":\"$organization\",\"db_pass\":\"a long password 1\",\"db_region\":\"local\"}")
  id=$(json "d.get('ref') or d" <<<"$answer")
  [[ $id =~ ^[a-z0-9-]+$ ]] || fail "no project was made: $answer"
  made+=("$id")
}

step "A server that says nothing"
sign_in
organization=$(studio GET /api/platform/organizations | json "d[0]['slug']")
[ -z "$(env_value SOCKET_PROJECT_NETWORKS)" ] || fail "this server already has the setting"
before=$(labelled)
! docker ps -a --format '{{.Names}}' | grep -q network-guard || fail "the firewall was asked for something"
make apart-one
make apart-two
for id in "${made[@]}"; do
  wait_for "$id did not start" is "$id" ACTIVE_HEALTHY
  keys[$id]=$(studio GET "/api/v1/projects/$id/api-keys?reveal=true" | json "next(k['api_key'] for k in d if k['name'] == 'anon')")
  # Containers are named after the inner ID
  inner[$id]=$(studio GET "/api/platform/projects/$id" | json "d.get('internal_ref') or d['ref']")
  inside "${inner[$id]}" "create table public.apart (who text); insert into public.apart values ('$id'); grant select on public.apart to anon; notify pgrst, 'reload schema'" >/dev/null
  wait_for "$id does not answer" answers "$id"
done
[ "$(labelled)" = "$before" ] || fail "a new project got networks that nobody asked for"
one=${inner[${made[0]}]} two=${inner[${made[1]}]}
echo "two new projects share the network they always did"

step "An upload from a page on another address"
for path in "" "/projects/${made[0]}"; do
  curl -sS -m 20 -D "$work/head" -o /dev/null -X OPTIONS "$base$path/storage/v1/object/photos/a.png" \
    -H 'Origin: https://app.example.com' -H 'Access-Control-Request-Method: POST' \
    -H 'Access-Control-Request-Headers: apikey,authorization,cache-control,content-type,x-metadata,x-upsert'
  allowed=$(tr -d '\r' <"$work/head" | sed -n 's/^access-control-allow-headers: *//Ip' | tr 'A-Z' 'a-z')
  for name in apikey authorization cache-control content-type x-metadata x-upsert; do
    [[ ",${allowed// /}," == *",$name,"* ]] || fail "${path:-the first project} does not allow $name: $allowed"
  done
done
echo "cache-control and x-metadata are allowed in the first project and in another"

step "Each project on networks of its own"
inside "$one" 'create extension if not exists dblink with schema extensions' supabase_admin >/dev/null
reach() {
  inside "$one" "select extensions.dblink_connect('apart', 'host=$1 port=5432 user=postgres dbname=postgres password=wrong connect_timeout=4')" 2>&1 || true
}
address=$(docker inspect "socket-$two-db" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' | cut -d' ' -f1)
reach "socket-$two-db" | grep -q 'password authentication failed' || fail "the check itself finds no way between two projects that share a network"
changed=yes
setting own
operator=$(env_value SOCKET_OPERATOR_TOKEN)
if [ -z "$operator" ]; then
  token=$(openssl rand -hex 32) operator=$token
  sed -i '/^SOCKET_OPERATOR_TOKEN=/d' .env
  echo "SOCKET_OPERATOR_TOKEN=$token" >>.env
fi
separate() {
  curl -sS -m 30 -H "Authorization: Bearer $operator" "$base/api/operator/organizations" |
    json "next(str(p['separate']) for o in (d if isinstance(d, list) else d['organizations']) for p in o['projects'] if p['id'] == '$1')"
}
docker compose up -d >"$work/up" 2>&1 || { tail -5 "$work/up"; fail "the stack did not start again"; }
# Nothing of a project is on a network that is not its own
elsewhere() {
  docker ps -aq --filter "label=socket.project=$1" | while read -r id; do networks_of "$id"; done |
    tr ' ' '\n' | grep -v '^$' | grep -vE "^(none|socket-$1-(network|functions-net|images-net))$" || true
}
apart() { [ "$(networks_of "socket-$1-db")" = "socket-$1-network " ] && [ -z "$(elsewhere "$1")" ]; }
both() { [ "$(networks_of "socket-$1-db" | wc -w)" = 2 ]; }
half=
for _ in $(seq 600); do
  for ref in "$one" "$two"; do both "$ref" && half=$ref && break 2; done
  sleep 0.3
done
[ -n "$half" ] || fail "no project was seen on both networks"
docker kill default-provisioner >/dev/null
both "$half" || fail "the helper was stopped too late for this check"
wait_for "Studio does not answer" curl -sf -m 5 -o /dev/null "$base/api/get-utc-time"
docker start default-provisioner >/dev/null
for id in "${made[@]}"; do wait_for "$id did not move" apart "${inner[$id]}"; done
for id in "${made[@]}"; do wait_for "$id does not answer after its move" answers "$id"; done
address=$(docker inspect "socket-$two-db" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
for host in "socket-$two-db" "$address" "socket-$two-auth" default-db; do
  answer=$(reach "$host")
  grep -qE 'could not translate host name|timed out|timeout expired|No route to host|Connection refused|Network is unreachable' <<<"$answer" ||
    fail "SQL in one project reaches $host: $answer"
done
for id in "${made[@]}"; do
  says() { [ "$(separate "$id")" = True ]; }
  wait_for "the operator API does not say that $id is separate" says
done
docker logs default-provisioner >"$work/log" 2>&1
grep -q "Project $half is not on networks of its own yet: .*socket-$half-db is on" "$work/log" ||
  fail "the log does not name the project that is on both networks"
echo "a helper that was stopped halfway brought the move to its end"
docker network connect "$(networks_of default-db | cut -d' ' -f1)" "socket-$one-db"
[ "$(separate "${made[0]}")" = False ] || fail "the operator API says that a project on a shared network is separate"
wait_for "$one is still on the shared network" apart "$one"
echo "both moved while they ran and kept their rows, and SQL in one reaches nothing of the other"

step "A paused project after the stack was taken down"
studio POST "/api/platform/projects/${made[1]}/pause" '{}' >/dev/null
wait_for "${made[1]} was not paused" is "${made[1]}" INACTIVE
docker compose down >"$work/down" 2>&1 || { tail -5 "$work/down"; fail "the stack did not stop"; }
docker compose up -d >"$work/up" 2>&1 || { tail -5 "$work/up"; fail "the stack did not start"; }
wait_for "Studio does not answer" curl -sf -m 5 -o /dev/null "$base/api/get-utc-time"
sign_in
wait_for "${made[0]} does not answer after the restart" answers "${made[0]}"
studio POST "/api/platform/projects/${made[1]}/restore" '{}' >/dev/null
wait_for "the paused project did not start" is "${made[1]}" ACTIVE_HEALTHY
wait_for "the paused project lost its row" answers "${made[1]}"
apart "$two" || fail "the paused project came back on another network"
echo "it starts, with its row"

step "A deleted project"
studio DELETE "/api/platform/projects/${made[1]}" >/dev/null
gone() { [ -z "$(docker network ls -q --filter "label=socket.project=$1")" ]; }
wait_for "the networks of a deleted project are still there" gone "$two"
echo "its networks are gone"
