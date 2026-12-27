#!/usr/bin/env bash
# Moves the default project's stored files to an S3 bucket and back, the way the dashboard
# does it, and checks that every file and every old version is still there.
#
#   tests/stack/outside-s3.sh       in the folder with docker-compose.yml and .env,
#                                   on a stack that tests/stack/check.sh passed
#
# It starts a throwaway S3 server next to the stack and removes it at the end. It also
# loses the volume with the settings on purpose, so it is for a throwaway install only.
# NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
s3_image=${SOCKET_TEST_S3_IMAGE:-rustfs/rustfs@sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620}
s3=socket-test-s3
jar=$(mktemp)
work=$(mktemp -d)
trap 'docker rm -f -v "$s3" >/dev/null 2>&1 || true; rm -rf "$jar" "$work"' EXIT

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
service=$(env_value SERVICE_ROLE_KEY)
storage() { # method, path, more for curl
  local method=$1 path=$2
  shift 2
  curl -sS -m 30 -X "$method" -H "apikey: $service" -H "Authorization: Bearer $service" "$@" "$base/storage/v1/$path"
}
location=/api/platform/projects/default/config/storage-location
act() {
  local answer
  answer=$(studio POST "$location" "$1")
  [ "$(status_of "$answer")" = 200 ] || fail "$1 answered $(status_of "$answer"): $(body_of "$answer")"
}
wait_job() { # what the job has to end as
  local answer
  for attempt in $(seq 120); do
    answer=$(body_of "$(studio GET "$location")")
    [ "$(json "d['job']['state']" <<<"$answer")" = running ] || break
    sleep 1
  done
  [ "$(json "d['job']['state']" <<<"$answer")" = "$1" ] || fail "the job ended as: $answer"
  json "d['job'].get('error') or d['job']['result']" <<<"$answer"
}
in_use() { body_of "$(studio GET "$location")" | json "'s3' if d['s3'] else 'here'"; }
# Name, version, type, cache setting and content of every stored copy
fingerprint() {
  docker exec default-db psql -U supabase_admin -d postgres -AtF' ' -c "
    select name, version, archived_at is not null from storage.objects
    where bucket_id = 'outside' and not is_delete_marker order by name, version" |
    while read -r name version old; do
      query=
      [ "$old" = f ] || query="?versionId=$version"
      storage GET "object/outside/$name$query" -D "$work/head" -o "$work/body"
      echo "$name $version $(head -n 1 "$work/head" | cut -d' ' -f2) $(tr -d '\r' <"$work/head" | grep -iE '^(content-type|cache-control):' | sort | tr '\n' ' ')$(sha256sum <"$work/body")"
    done
}
same_files() {
  fingerprint >"$work/now"
  diff "$work/before" "$work/now" >&2 || fail "files differ after: $1"
  echo "all $(wc -l <"$work/now") copies are the same after: $1"
}

step "Sign in and start a throwaway S3 server"
login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
[ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ] || fail "sign-in failed"
[ "$(in_use)" = here ] || fail "this stack's files are not on this server"
network=$(docker inspect default-storage -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' | cut -d' ' -f1)
docker rm -f -v "$s3" >/dev/null 2>&1 || true
docker run -d --name "$s3" --network "$network" -e RUSTFS_ACCESS_KEY=test-access \
  -e RUSTFS_SECRET_KEY=test-secret-key -e RUSTFS_VOLUMES=/data -e RUSTFS_ADDRESS=:9000 "$s3_image" >/dev/null
for attempt in $(seq 30); do
  docker exec -i default-storage node - "$s3" 2>/dev/null <<'JS' && break
const { S3Client, CreateBucketCommand } = require('@aws-sdk/client-s3')
const client = new S3Client({
  endpoint: `http://${process.argv[2]}:9000`, region: 'us-east-1', forcePathStyle: true,
  credentials: { accessKeyId: 'test-access', secretAccessKey: 'test-secret-key' },
})
client.send(new CreateBucketCommand({ Bucket: 'socket-files' })).then(() => process.exit(0), () => process.exit(1))
JS
  [ "$attempt" -lt 30 ] || fail "the test S3 server did not start"
  sleep 1
done

step "Store files with old versions"
storage POST bucket -H 'Content-Type: application/json' -d '{"id":"outside","name":"outside","public":true}' >/dev/null
[ "$(status_of "$(studio PATCH /api/platform/storage/default/buckets/outside/versions '{"on":true}')")" = 200 ] || fail "versions"
put() { storage POST "object/outside/$1" -H 'x-upsert: true' -H "Content-Type: $2" -H 'Cache-Control: max-age=77' --data-binary "$3" >/dev/null; }
put notes.txt text/plain one
put notes.txt text/plain two
put empty.txt text/plain ''
put gone.txt text/plain deleted
storage DELETE object/outside/gone.txt >/dev/null
head -c 20000000 /dev/urandom >"$work/big.bin"
put folder/big.bin application/octet-stream "@$work/big.bin"
base64 -d >"$work/dot.png" <<<iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP4z8CABzGMSjNgCRYAt8pjnQuW8k4AAAAASUVORK5CYII=
put dot.png image/png "@$work/dot.png"
fingerprint >"$work/before"
[ "$(wc -l <"$work/before")" = 6 ] || fail "expected 6 copies: $(cat "$work/before")"
link=$(storage POST object/sign/outside/notes.txt -H 'Content-Type: application/json' -d '{"expiresIn":3600}' | json "d['signedURL']")

step "A wrong key changes nothing"
place() { python3 -c 'import json,sys; print(json.dumps({"action":"check","endpoint":sys.argv[1],"region":"us-east-1","bucket":"socket-files","pathStyle":True,"accessKey":"test-access","secretKey":sys.argv[2]}))' "http://$s3:9000" "$1"; }
act "$(place wrong)"
wait_job failed
[ "$(in_use)" = here ] || fail "the place changed"

step "Move the files to the S3 bucket"
act "$(place test-secret-key)"
wait_job done
act '{"action":"move-to-s3"}'
wait_job done
[ "$(in_use)" = s3 ] || fail "the files are not in the bucket"
same_files "the move to S3"
code=$(storage GET 'render/image/public/outside/dot.png?width=5' -o "$work/small" -w '%{http_code}')
[ "$code" = 200 ] || fail "resizing an image from the bucket answered $code: $(head -c 300 "$work/small")"
[ "$(curl -sS "$base/storage/v1$link")" = two ] || fail "a signed link from before the move stopped working"
echo "resizing and links from before the move work"

step "A new file is in the bucket and not on this server"
put later.txt text/plain later
docker exec default-storage sh -c 'ls /var/lib/storage/stub/stub/outside' | grep -q later && fail "it is on this server"
fingerprint >"$work/before"

step "Removing the copy on this server leaves every file in place"
act '{"action":"remove-local-copy"}'
wait_job done
same_files "the copy was removed"

step "A server that lost its settings volume finds its files again"
# The scheduler writes the place into the database within a minute
for attempt in $(seq 40); do
  kind=$(docker exec default-db psql -U supabase_admin -d postgres -Atc \
    "select value ->> 'kind' from _socket_metadata.project_settings where project_ref = 'default' and key = 'storage_place'")
  [ "$kind" = s3 ] && break
  [ "$attempt" -lt 40 ] || fail "the place is not in the database"
  sleep 2
done
docker compose rm -sf studio storage kong >/dev/null 2>&1
docker volume rm "$(docker volume ls -q | grep 'default_service-config$')" >/dev/null
docker compose up -d >/dev/null 2>&1
for attempt in $(seq 90); do
  [ "$(status_of "$(studio GET "$location" 2>/dev/null || true)")" = 200 ] && [ "$(in_use)" = s3 ] && break
  [ "$attempt" -lt 90 ] || fail "Storage did not go back to the bucket"
  sleep 2
done
wait_job done
same_files "the settings volume was lost"

step "Move the files back to this server, to the bucket once more, and back"
act '{"action":"move-here"}'
wait_job done
act "$(place test-secret-key)"
wait_job done
act '{"action":"move-to-s3"}'
wait_job done
same_files "the second move to the same bucket"
act '{"action":"move-here"}'
wait_job done
[ "$(in_use)" = here ] || fail "the files are not on this server"
docker rm -f -v "$s3" >/dev/null
same_files "the move back, with the S3 server gone"

step "A new key for signed links"
sign() { storage POST object/sign/outside/notes.txt -H 'Content-Type: application/json' -d '{"expiresIn":3600}' | json "d['signedURL']"; }
open_link() { curl -sS -o /dev/null -w '%{http_code}' "$base/storage/v1$1"; }
key=/api/platform/projects/default/config/storage-link-key
ready() {
  [ "$(status_of "$(studio POST "$key")")" = 200 ] || fail "changing the key"
  for attempt in $(seq 30); do
    [ "$(storage GET status -o /dev/null -w '%{http_code}')" = 200 ] && return
    sleep 1
  done
  fail "Storage did not come back"
}
ready
first=$(sign)
[ "$(open_link "$first")" = 200 ] || fail "a link made with the new key does not work"
[ "$(open_link "$link")" = 200 ] || fail "a link from before the first key has to work until it expires"
ready
[ "$(open_link "$first")" = 400 ] || fail "a link made with the old key still works: $(open_link "$first")"
[ "$(open_link "$(sign)")" = 200 ] || fail "a link made with the newest key does not work"
echo "links of the key before are stopped, new ones work"

storage POST bucket/outside/empty >/dev/null
storage DELETE bucket/outside >/dev/null
printf '\nMoving files to S3 and back works on %s.\n' "$(uname -m)"
