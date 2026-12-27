#!/usr/bin/env bash
# What used to work on the first project only, on a project of its own: the upload size, the S3
# key, the key for links, an outside S3 bucket and the Realtime limits. Then what a person does
# with a database that is busy, the log of what users did, a saved report and, on Postgres 17,
# live tables of a MySQL database.
#
#   tests/stack/every-project.sh    in the folder with docker-compose.yml and .env, with
#                                   SOCKET_PIPELINES_PRIVATE_ADDRESSES=on in .env
#
# It starts a throwaway S3 server and a throwaway MySQL and removes both at the end. It adds a
# project, for a throwaway install only. NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
s3_image=${SOCKET_TEST_S3_IMAGE:-rustfs/rustfs@sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620}
mysql_image=${SOCKET_TEST_MYSQL_IMAGE:-mysql:8.4}
s3=socket-test-s3 mysql=socket-test-mysql
jar=$(mktemp)
work=$(mktemp -d)
trap 'kill $(jobs -p) 2>/dev/null || true; docker rm -f -v "$s3" "$mysql" >/dev/null 2>&1 || true; rm -rf "$jar" "$work"' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
studio() { # method, path, optional JSON. Prints the body, then the status on the last line.
  curl -sS -m 250 -b "$jar" -c "$jar" -X "$1" -w '\n%{http_code}' \
    ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"
}
ok() { # method, path, optional JSON. Prints the body.
  local answer
  answer=$(studio "$@")
  case $(status_of "$answer") in 200 | 201 | 202) body_of "$answer" ;; *) fail "$1 $2 answered $(status_of "$answer"): $(body_of "$answer" | head -c 400)" ;; esac
}
refused() { # words of the reason, method, path, JSON
  local words=$1 answer
  shift
  answer=$(studio "$@")
  [[ $(status_of "$answer") == 4* ]] || fail "$1 $2 answered $(status_of "$answer"), expected a refusal"
  grep -qi "$words" <<<"$answer" || fail "$1 $2 was refused for another reason: $(body_of "$answer")"
}

step "Sign in and create a project with Realtime"
login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
ok POST /api/self-hosted/sign-in "$login" >/dev/null
made=$(ok POST /api/platform/projects '{"name":"Every project","organization_slug":"default-org-slug"}')
ref=$(json "d['ref']" <<<"$made")
internal=$(json "d.get('internal_ref') or d['ref']" <<<"$made")
wait_ready() {
  local attempt
  for attempt in $(seq 80); do
    [ "$(body_of "$(studio GET "/api/platform/projects/$ref/status")" | json "d.get('status')" 2>/dev/null)" = ACTIVE_HEALTHY ] && return 0
    sleep 4
  done
  fail "the project is not ready"
}
services() { # what to switch, as JSON
  local attempt state
  ok PATCH "/api/platform/projects/$ref/services" "{\"services\":$1}" >/dev/null
  for attempt in $(seq 60); do
    sleep 3
    state=$(body_of "$(studio GET "/api/platform/projects/$ref/services")" | json "(d.get('job') or {}).get('state')")
    [ "$state" = running ] && continue
    [ "$state" != failed ] || fail "switching services failed: $(ok GET "/api/platform/projects/$ref/services")"
    return 0
  done
  fail "switching services took too long"
}
wait_ready
services '{"realtime":true}'
key=$(ok GET "/api/platform/projects/$ref/connection" | json "d['service_role_key']")
first_key=$(env_value SERVICE_ROLE_KEY)
storage() { # project path, its key, method, path, more for curl
  local at=$1 with=$2 method=$3 path=$4
  shift 4
  curl -sS -m 60 -X "$method" -H "apikey: $with" -H "Authorization: Bearer $with" "$@" "$base$at/storage/v1/$path"
}
own() { storage "/projects/$ref" "$key" "$@"; }
first() { storage "" "$first_key" "$@"; }
settings=/api/platform/projects/$ref/config

step "Its own upload size, which the first project does not feel"
for bucket_of in own first; do
  $bucket_of POST bucket -H 'Content-Type: application/json' -d '{"id":"every","name":"every","public":false}' >/dev/null
done
head -c 3000000 /dev/urandom >"$work/three-mb"
upload() { "$1" POST "object/every/$2" -H 'x-upsert: true' -H 'Content-Type: application/octet-stream' --data-binary "@$work/three-mb" -o /dev/null -w '%{http_code}'; }
[ "$(upload own a)" = 200 ] || fail "a file of 3 MB was refused before the change"
before=$(ok GET /api/platform/projects/default/config/storage)
[ "$(ok PATCH "$settings/storage" '{"fileSizeLimit":1000000}' | json "d['fileSizeLimit']")" = 1000000 ] || fail "the limit did not come back"
[ "$(upload own a)" != 200 ] || fail "a file of 3 MB was taken with a limit of 1 MB"
[ "$(upload first a)" = 200 ] || fail "the first project got the limit of the other one"
[ "$(ok GET /api/platform/projects/default/config/storage)" = "$before" ] || fail "the settings of the first project changed"
echo "3 MB: refused here, taken there"

step "The limit stays when the service is made again"
resizing() { ok GET "$settings/storage" | json "d['features']['imageTransformation']['enabled']"; }
services '{"realtime":true,"images":false}'
[ "$(resizing)" = False ] || fail "image resizing is off, and the settings say it is on"
refused 'resizing' PATCH "$settings/storage" '{"features":{"imageTransformation":{"enabled":true}}}'
services '{"realtime":true,"images":true}'
[ "$(resizing)" = True ] || fail "image resizing is on, and the settings say it is off"
[ "$(upload own a)" != 200 ] || fail "the limit was lost when Storage was made again"
ok PATCH "$settings/storage" '{"fileSizeLimit":20000000}' >/dev/null
[ "$(upload own a)" = 200 ] || fail "a file of 3 MB was refused with a limit of 20 MB"

step "Its own S3 key, at its own address"
credentials=/api/platform/storage/$ref/credentials
made=$(ok POST "$credentials" '{"description":"Stack check"}')
access=$(json "d['data']['access_key'] if 'data' in d else d['access_key']" <<<"$made")
secret=$(json "d['data']['secret_key'] if 'data' in d else d['secret_key']" <<<"$made")
s3_list() { # project path
  curl -sS -m 30 --aws-sigv4 "aws:amz:stub:s3" --user "$access:$secret" -H 'x-amz-content-sha256: UNSIGNED-PAYLOAD' "$base$1/storage/v1/s3"
}
grep -q '<Name>every</Name>' <<<"$(s3_list "/projects/$ref")" || fail "the S3 key does not list the buckets: $(s3_list "/projects/$ref" | head -c 400)"
! grep -q '<Name>' <<<"$(s3_list "")" || fail "the S3 key of this project opens the first one"
! ok GET "$credentials" | grep -qF "$secret" || fail "the secret can be read again"
echo "it lists this project's buckets and nothing else"

step "A new key for links stops the older links"
sign() { own POST object/sign/every/a -H 'Content-Type: application/json' -d '{"expiresIn":3600}' | json "d['signedURL']"; }
open_link() { curl -sS -o /dev/null -w '%{http_code}' "$base/projects/$ref/storage/v1$1"; }
oldest=$(sign)
ok POST "$settings/storage-link-key" '{}' >/dev/null
second=$(sign)
[ "$(open_link "$second")" = 200 ] || fail "a new link does not open"
ok POST "$settings/storage-link-key" '{}' >/dev/null
[ "$(open_link "$second")" != 200 ] || fail "a link made with the key before still opens"
[ "$(open_link "$(sign)")" = 200 ] || fail "a link made with the newest key does not open"
[ "$(open_link "$oldest")" = 200 ] || echo "a link from before the first change does not open"

step "Its own Realtime limits"
limits=$settings/realtime
first_limits=$(ok GET /api/platform/projects/default/config/realtime)
ok PATCH "$limits" '{"max_concurrent_users":7,"private_only":true}' >/dev/null
[ "$(ok GET "$limits" | json "(d['max_concurrent_users'], d['private_only'])")" = "(7, True)" ] || fail "the limits did not come back"
[ "$(ok GET /api/platform/projects/default/config/realtime)" = "$first_limits" ] || fail "the limits of the first project changed"
tenant() { docker exec default-db psql -U supabase_admin -d postgres -qtAc "$1"; }
[ "$(tenant "select max_concurrent_users from _realtime.tenants where external_id = '$internal'")" = 7 ] || fail "Realtime does not have the limit"
# As after an update of the service, which writes the limits it starts with
tenant "update _realtime.tenants set max_concurrent_users = 200 where external_id = '$internal'"
for attempt in $(seq 40); do
  [ "$(tenant "select max_concurrent_users from _realtime.tenants where external_id = '$internal'")" = 7 ] && break
  [ "$attempt" -lt 40 ] || fail "the saved limit was not put back"
  sleep 3
done
echo "saved, separate from the first project, and put back"

step "Its files in an outside S3 bucket, and back"
place=$settings/storage-location
in_use() { ok GET "$place" | json "'s3' if d['s3'] else 'here'"; }
wait_move() {
  local attempt answer
  for attempt in $(seq 120); do
    answer=$(ok GET "$place")
    [ "$(json "d['job']['state']" <<<"$answer")" = running ] || break
    sleep 1
  done
  [ "$(json "d['job']['state']" <<<"$answer")" = done ] || fail "the job ended as: $answer"
}
docker rm -f -v "$s3" "$mysql" >/dev/null 2>&1 || true
# On Docker's own network and not on Socket's, as an S3 service elsewhere would be
docker run -d --name "$s3" -e RUSTFS_ACCESS_KEY=test-access -e RUSTFS_SECRET_KEY=test-secret-key \
  -e RUSTFS_VOLUMES=/data -e RUSTFS_ADDRESS=:9000 -p 19000:9000 "$s3_image" >/dev/null
gateway=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
for attempt in $(seq 30); do
  docker exec -i default-storage node - "$gateway" 2>/dev/null <<'JS' && break
const { S3Client, CreateBucketCommand } = require('@aws-sdk/client-s3')
const client = new S3Client({
  endpoint: `http://${process.argv[2]}:19000`, region: 'us-east-1', forcePathStyle: true,
  credentials: { accessKeyId: 'test-access', secretAccessKey: 'test-secret-key' },
})
client.send(new CreateBucketCommand({ Bucket: 'every-project' })).then(() => process.exit(0), () => process.exit(1))
JS
  [ "$attempt" -lt 30 ] || fail "the test S3 server did not start"
  sleep 1
done
bucket() { printf '{"action":"check","endpoint":"%s","region":"us-east-1","bucket":"every-project","pathStyle":true,"accessKey":"test-access","secretKey":"test-secret-key"}' "$1"; }
refused 'https' POST "$place" "$(bucket http://default-provisioner:3002)"
refused 'server itself' POST "$place" "$(bucket http://127.0.0.1:3002)"
own_network=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' default-provisioner | awk '{print $1}')
refused 'network' POST "$place" "$(bucket "http://$own_network:3002")"
ok POST "$place" "$(bucket "http://$gateway:19000")" >/dev/null
wait_move
sum=$(sha256sum <"$work/three-mb")
same_file() { [ "$(own GET object/every/a | sha256sum)" = "$sum" ] || fail "the file is not the same $1"; }
ok POST "$place" '{"action":"move-to-s3"}' >/dev/null
wait_move
[ "$(in_use)" = s3 ] || fail "the files did not move"
same_file "in the bucket"
[ "$(upload own b)" = 200 ] || fail "nothing can be stored in the bucket"
[ "$(upload own a)" = 200 ] || fail "nothing can be stored in the bucket"
# The volume with the settings gets lost, and the scheduler puts everything back
docker run --rm -v "socket-$internal-storage-config:/lost" --entrypoint sh "$(docker inspect -f '{{.Config.Image}}' default-storage)" -c 'rm -f /lost/*'
docker restart "socket-$internal-storage" >/dev/null
for attempt in $(seq 60); do
  [ "$(in_use)" = s3 ] && [ "$(ok GET "$place" | json "d['job']['state']")" != running ] && break
  [ "$attempt" -lt 60 ] || fail "the files are not back in the bucket after the settings were lost"
  sleep 3
done
wait_ready
same_file "after the settings were lost"
ok POST "$place" '{"action":"move-here"}' >/dev/null
wait_move
[ "$(in_use)" = here ] || fail "the files did not come back"
same_file "back on this server"
[ "$(first GET object/every/a | sha256sum)" = "$sum" ] || fail "the first project lost its file"
echo "there and back, also with the settings volume lost"

step "A busy database: who waits for whom, and stopping it"
busy=/api/platform/database/$ref
as_owner() { docker exec -e PGAPPNAME="$1" "socket-$internal-db" psql -h 127.0.0.1 -U postgres -d postgres -c "$2" >"$work/$1.log" 2>&1; }
docker exec "socket-$internal-db" psql -U postgres -d postgres -qc 'create table public.busy (id int); insert into public.busy values (1)'
as_owner holds 'begin; update public.busy set id = 2; select pg_sleep(300)' &
sleep 2
as_owner waits 'update public.busy set id = 3' &
docker exec -e PGAPPNAME=server "socket-$internal-db" psql -U supabase_admin -d postgres -c 'select pg_sleep(20)' >/dev/null &
sleep 2
listed=$(ok GET "$busy/observability-stats?section=connections")
session() { json "next(json.dumps({'pid': s['pid'], 'startedAt': s['startedAt'], 'queryStartedAt': s['queryStartedAt'], 'how': '$2'}) for s in d['sessions'] if $1)" <<<"$listed"; }
holder=$(session "s['applicationName'] == 'holds'" query)
[ "$(json "next(s['blockedBy'] for s in d['sessions'] if s['applicationName'] == 'waits')" <<<"$listed")" = "$(json "d['pid']" <<<"$holder")" ] || fail "the session that holds the others up is not named: $listed"
[ "$(json "d['connections']['blocked']" <<<"$listed")" = 1 ] || fail "the number of waiting sessions is wrong"
refused 'belongs to Socket' POST "$busy/stop-session" "$(session "s['applicationName'] == 'server'" session)"
refused 'ended' POST "$busy/stop-session" "$(json "json.dumps({**d, 'queryStartedAt': '1.5'})" <<<"$holder")"
ok POST "$busy/stop-session" "$holder" >/dev/null
wait
grep -q 'canceling statement' "$work/holds.log" || fail "the query was not stopped: $(cat "$work/holds.log")"
grep -q 'UPDATE 1' "$work/waits.log" || fail "the one that waited did not go on: $(cat "$work/waits.log")"
echo "stopped the one, and the other went on"

step "What users did"
anon=$(ok GET "/api/platform/projects/$ref/connection" | json "d.get('anon_key') or d.get('anonKey')")
own_auth() { curl -sS -m 30 -H "apikey: $key" -H "Authorization: Bearer $key" -H 'Content-Type: application/json' "$base/projects/$ref/auth/v1/$1" -d "$2"; }
own_auth admin/users '{"email":"someone@stack-check.test","password":"a-long-password-1","email_confirm":true}' >/dev/null
curl -sS -o /dev/null -H "apikey: $anon" -H 'Content-Type: application/json' "$base/projects/$ref/auth/v1/token?grant_type=password" -d '{"email":"someone@stack-check.test","password":"a-long-password-1"}'
log=/api/platform/auth/$ref/audit-log
[ "$(ok GET "$log?action=login&search=SOMEONE@stack" | json "[(e['actor'], e['action']) for e in d['entries']]")" = "[('someone@stack-check.test', 'login')]" ] || fail "the sign-in is not in the log: $(ok GET "$log")"
[ "$(ok GET "$log?search=nobody%25" | json "len(d['entries'])")" = 0 ] || fail "a search finds what it should not"
[ "$(ok GET "/api/platform/auth/default/audit-log?search=someone@stack" | json "len(d['entries'])")" = 0 ] || fail "the first project shows a user of another one"

step "A report stays saved"
report=$(python3 -c 'import uuid; print(uuid.uuid4())')
body="{\"id\":\"$report\",\"type\":\"report\",\"name\":\"Stack check\",\"description\":\"\",\"content\":{\"schema_version\":1,\"period_start\":{\"time_period\":\"7d\",\"date\":\"\"},\"period_end\":{\"time_period\":\"today\",\"date\":\"\"},\"interval\":\"1d\",\"layout\":[{\"id\":\"x\",\"x\":0,\"y\":0,\"w\":1,\"h\":1,\"label\":\"Requests\",\"attribute\":\"total_requests\"}]}}"
ok PUT "/api/platform/projects/$ref/content" "$body" >/dev/null
[ "$(ok GET "/api/platform/projects/$ref/content?type=report" | json "[r['name'] for r in d['data']]")" = "['Stack check']" ] || fail "the report was not saved"
[ "$(ok GET "/api/platform/projects/default/content?type=report" | json "[r['name'] for r in d['data'] if r['id'] == '$report']")" = "[]" ] || fail "the report shows in another project"

step "Live tables of a MySQL database"
connectors=/api/v1/projects/$ref/database/mysql-connectors
if [ "$(ok GET "$connectors" | json "d['support']['available']")" = True ]; then
  docker run -d --name "$mysql" -e MYSQL_ROOT_PASSWORD=root-password -e MYSQL_DATABASE=shop -p 13306:3306 "$mysql_image" >/dev/null
  for attempt in $(seq 60); do
    docker exec "$mysql" mysql --default-character-set=utf8mb4 -h127.0.0.1 -uroot -proot-password shop -e "create table if not exists orders (id int primary key, title varchar(50)); replace into orders values (1, 'Größe'); create user if not exists 'reader'@'%' identified by 'p@ss:w/rd'; grant select on shop.* to 'reader'@'%';" >/dev/null 2>&1 && break
    [ "$attempt" -lt 60 ] || fail "the test MySQL did not start"
    sleep 2
  done
  address="\"host\":\"$gateway\",\"port\":13306,\"database_name\":\"shop\",\"username\":\"reader\""
  refused 'password\|refused\|denied' POST "$connectors/test" "{$address,\"password\":\"wrong\"}"
  [ "$(ok POST "$connectors/test" "{$address,\"password\":\"p@ss:w/rd\"}" | json "d['tableCount']")" = 1 ] || fail "the test does not find the table"
  ok POST "$connectors" "{\"name\":\"Shop\",$address,\"password\":\"p@ss:w/rd\",\"foreign_schema\":\"mysql_shop\"}" >/dev/null
  read_it() { docker exec "socket-$internal-db" psql -U postgres -d postgres -qtAc "set role $1; select title from mysql_shop.orders" 2>&1; }
  [ "$(read_it service_role)" = 'Größe' ] || fail "the row does not arrive: $(read_it service_role)"
  grep -q 'permission denied' <<<"$(read_it anon)" || fail "a visitor can read the MySQL tables"
  ! ok GET "$connectors" | grep -qF 'p@ss' || fail "the password comes back"
  id=$(ok GET "$connectors" | json "d['connectors'][0]['id']")
  ok DELETE "$connectors/$id" >/dev/null
  [ "$(docker exec "socket-$internal-db" psql -U supabase_admin -d postgres -qtAc "select count(*) from pg_namespace where nspname = 'mysql_shop'")" = 0 ] || fail "disconnecting left the schema behind"
  [ "$(docker exec "$mysql" mysql -uroot -proot-password shop -Nse 'select count(*) from orders' 2>/dev/null)" = 1 ] || fail "disconnecting changed the MySQL database"
  echo "read live, closed to visitors, and gone after disconnecting"
else
  refused 'Postgres 17' POST "$connectors/test" '{"host":"example.com","database_name":"shop","username":"a","password":"b"}'
  echo "this project runs Postgres 15, and the page says what to do"
fi

step "Deleting the project takes its settings along"
ok DELETE "/api/platform/projects/$ref" >/dev/null
for attempt in $(seq 30); do
  docker ps -aq --filter "name=socket-$internal" | grep -q . || break
  [ "$attempt" -lt 30 ] || fail "containers of the deleted project are left"
  sleep 2
done

step "Everything passed on $(uname -m)"
