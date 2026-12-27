#!/usr/bin/env bash
# Restores a backup of one server on another: a new install with secrets of its own.
#
#   SOCKET_STACK_CHECK=throwaway tests/stack/other-server.sh
#
# It DELETES the running stack with all its data, and starts a new one from this folder. The
# backup and the old PG_META_CRYPTO_KEY are all that is taken along, as docs and dashboard say.
set -euo pipefail
cd "$(dirname "$0")/../.."
[ "${SOCKET_STACK_CHECK:-}" = throwaway ] || { echo "This deletes the running stack. Set SOCKET_STACK_CHECK=throwaway"; exit 1; }
base=http://localhost:${KONG_HTTP_PORT:-8000}
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
fail() { echo "FAILED: $*" >&2; exit 1; }
env_value() { sed -n "s/^$1=//p" .env | tail -1; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
studio() { curl -sS -m 120 -b "$work/jar" -c "$work/jar" -X "$1" "$base$2" -H 'Content-Type: application/json' ${3:+-d "$3"}; }
sign_in() {
  rm -f "$work/jar"
  local body; body=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
  for _ in $(seq 60); do studio POST /api/self-hosted/sign-in "$body" 2>/dev/null | grep -q '"success":true' && return; sleep 3; done
  fail "sign-in failed"
}
sql() { docker exec -i default-db psql -U supabase_admin -d postgres -X -q -At -v ON_ERROR_STOP=1 "$@"; }

echo "== The first server"
sign_in
sql -c "create table if not exists public.moved (note text); truncate public.moved; insert into public.moved values ('from the first server')"
# A record that is sealed: the login of another storage
studio POST /api/v1/projects/default/storage/gateways \
  '{"name":"moved","endpoint_url":"https://s3.example.com","access_key":"AK","secret_key":"moved-secret-value"}' >"$work/gateway"
sql -c "select secret_key from _socket_metadata.remote_storage_gateways where name = 'moved'" | grep -q '^sealed:' || fail "the record is not sealed: $(cat "$work/gateway")"
token=$(studio POST /api/platform/profile/access-tokens '{"name":"moved","access":"read"}' | json "d['token']")
studio POST /api/platform/database/default/backups '{}' >/dev/null
for _ in $(seq 90); do
  name=$(studio GET /api/platform/database/default/backups | json "'' if d['socket']['running'] else sorted(b['name'] for b in d['socket']['backups'])[-1]")
  [ -n "$name" ] && break; sleep 2
done
[ -n "$name" ] || fail "no backup was made"
docker cp "default-studio:/app/backups/$name" "$work/$name" >/dev/null
old_key=$(env_value PG_META_CRYPTO_KEY)
[ "${#old_key}" -ge 16 ] || fail "this server has no PG_META_CRYPTO_KEY"

echo "== A new server, with secrets of its own"
cp .env "$work/env"
docker ps -aq --filter name=^socket- --filter name=^default-backup-job- --filter name=^default-updater | xargs -r docker rm -f >/dev/null
docker compose down -v --remove-orphans >/dev/null 2>&1 || true
docker volume ls -q | { grep '^socket-' || true; } | xargs -r docker volume rm >/dev/null
cp .env.example .env; python3 gen-keys.py >/dev/null
grep -E '^(SOCKET_STUDIO_VERSION|SOCKET_STUDIO_PULL|SOCKET_PROXY_NETWORK|SOCKET_PROXY_NETWORK_EXTERNAL)=' "$work/env" >>.env || true
[ "$(env_value PG_META_CRYPTO_KEY)" != "$old_key" ] || fail "the new server has the old key"
echo "SOCKET_ENCRYPTION_KEY=$old_key" >>.env
docker compose up -d --quiet-pull >"$work/up" 2>&1 || { tail -5 "$work/up"; fail "the new server did not start"; }
sign_in
sql -c "select to_regclass('public.moved') is null" | grep -qx t || fail "the new server is not empty"

echo "== The backup on the new server"
./restore-backup.sh "$work/$name" --yes >"$work/restore" 2>&1 || { tail -5 "$work/restore"; fail "the restore failed"; }
sign_in
[ "$(sql -c 'select note from public.moved')" = "from the first server" ] || fail "the data did not come along"
code=$(curl -sS -o "$work/rows" -w '%{http_code}' "$base/rest/v1/moved?select=note" -H "apikey: $(env_value SERVICE_ROLE_KEY)" -H "Authorization: Bearer $(env_value SERVICE_ROLE_KEY)")
[ "$code" = 200 ] || fail "the Data API of the new server answers $code: $(cat "$work/rows")"
# Its own key, and the old one that opens what came along
listed() { docker exec default-studio node -e '
  const keys = JSON.parse(require("fs").readFileSync("/app/backups/server-keys.json")); process.stdout.write(String(keys.keys.length))'; }
for _ in $(seq 60); do [ "$(listed)" -ge 2 ] && break; sleep 3; done
[ "$(listed)" -ge 2 ] || fail "the new server did not take over the key of the old one"
code=$(curl -sS -o "$work/projects" -w '%{http_code}' "$base/v1/projects" -H "Authorization: Bearer $token")
[ "$code" = 200 ] || fail "an access token that came along answers $code: $(cat "$work/projects")"
opened=$(studio GET /api/v1/projects/default/storage/gateways)
grep -q '"moved"' <<<"$opened" || fail "the storage login did not come along: $opened"
grep -qi 'cannot be read\|could not be opened' <<<"$opened" && fail "the storage login cannot be opened: $opened"
SOCKET_STACK_CHECK=throwaway tests/stack/read-only.sh
echo "data, sealed records and access tokens of the first server work on the new one"
