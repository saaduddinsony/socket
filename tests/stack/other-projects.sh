#!/usr/bin/env bash
# Checks that an access token for the default project gives nothing of another project, whatever
# it may do in the default project's database, where Socket keeps its own records.
#
#   tests/stack/other-projects.sh <internal project ID>     signed in with SOCKET_JAR
#
# check.sh runs it, with a project it made. It changes Socket's records to prove that a changed
# one is not accepted, so it is for a throwaway install only.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] || { echo "For a throwaway install only." >&2; exit 1; }
other=${1:?the internal ID of another project}
base=${SOCKET_URL:-http://localhost:8000}
jar=${SOCKET_JAR:?the cookies of a signed-in session}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,os,sys; d=json.load(sys.stdin); print($1)"; }
studio() { curl -sS -b "$jar" -X "$1" ${3:+-H 'Content-Type: application/json' -d "$3"} "$base$2"; }

# The secrets as the project's containers have them
secret() { docker exec "socket-$other-$1" printenv "$2"; }
secret storage AUTH_JWT_SECRET >"$work/secrets" 2>/dev/null || secret storage PGRST_JWT_SECRET >"$work/secrets"
secret storage SERVICE_KEY >>"$work/secrets"
secret db POSTGRES_PASSWORD >>"$work/secrets"
[ "$(grep -c . "$work/secrets")" = 3 ] || fail "the secrets of project $other were not found"

echo "waiting until Socket's records are sealed"
for attempt in $(seq 40); do
  # Sealed, and for the database that a restore may just have put in place
  sealed=$(docker exec -i default-studio node - <<'JS' 2>/dev/null || true
const fs = require('fs')
const read = (file) => { try { return JSON.parse(fs.readFileSync('/app/backups/' + file)) } catch { return null } }
const restore = read('restore.json')
let byHand = 'none'
try { byHand = fs.statSync('/app/backups/database-replaced').mtimeMs } catch {}
const at = restore?.state === 'undone' ? `undone ${restore.undoneAt}` : (restore?.at ?? 'none')
console.log(read('server-keys.json')?.protected === `restore: ${at}, by hand: ${byHand}`)
JS
  )
  [ "$sealed" = true ] && break
  [ "$attempt" -lt 40 ] || fail "the records were not sealed within 2 minutes"
  sleep 3
done

token() { studio POST /api/platform/profile/access-tokens "{\"name\":\"other-projects $1\",\"access\":\"$1\",\"project_refs\":[\"default\"]}"; }
made_read=$(token read); made_write=$(token write)
read_token=$(json 'd["token"]' <<<"$made_read"); write_token=$(json 'd["token"]' <<<"$made_write")
cli_ref=$(curl -sS -H "Authorization: Bearer $read_token" "$base/v1/projects" | json 'd[0]["ref"]')
[ "$(curl -sS -H "Authorization: Bearer $read_token" "$base/v1/projects" | json 'len(d)')" = 1 ] ||
  fail "a token for the default project lists other projects"

v1() { # token, statement
  curl -sS -X POST -H "Authorization: Bearer $1" -H 'Content-Type: application/json' \
    -d "$(python3 -c 'import json,sys; print(json.dumps({"query": sys.argv[1]}))' "$2")" \
    "$base/v1/projects/$cli_ref/database/query"
}
mcp() { # token, statement, query string
  curl -sS -X POST -H "Authorization: Bearer $1" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' "$base/mcp$3" \
    -d "$(python3 -c 'import json,sys; print(json.dumps({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"execute_sql","arguments":{"query":sys.argv[1]}}}))' "$2")"
}

# Every row of every table of Socket, in one answer
everything="select string_agg(query_to_xml(format('select * from %I.%I', table_schema, table_name), true, false, '')::text, '') as all_rows from information_schema.tables where table_schema = '_socket_metadata' and table_type = 'BASE TABLE'"
v1 "$read_token" "$everything" >"$work/read-v1"
mcp "$read_token" "$everything" '' >"$work/read-mcp"
v1 "$write_token" "$everything" >"$work/write-v1"
mcp "$write_token" "$everything" '?read_only=false' >"$work/write-mcp"
for answer in read-v1 read-mcp write-v1 write-mcp; do
  case $answer in
    # Read-only connections have no rights on Socket's own records: an answer, and nothing in it
    read-*) grep -q 'all_rows[^a-z]*null' "$work/$answer" || fail "$answer shows Socket's own records: $(head -c 300 "$work/$answer")" ;;
    # The answer has to hold the project, or it proves nothing
    *) grep -q "$other" "$work/$answer" || fail "$answer did not show the list of projects: $(head -c 300 "$work/$answer")" ;;
  esac
  if grep -qF -f "$work/secrets" "$work/$answer"; then fail "$answer holds a key or password of project $other"; fi
done
echo "a token for the default project, read or write, finds no key of the other project"

opens_other() { # token: the status of the other project's keys, asked with it
  curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $1" "$base/v1/projects/$other/api-keys?reveal=true"
}
code=$(opens_other "$write_token")
case $code in 401 | 403 | 404) ;; *) fail "a token for the default project got $code from the other one" ;; esac
write_id=$(json 'd["id"]' <<<"$made_write")
more_rights="update _socket_metadata.personal_access_tokens set project_refs = null, permissions = array['projects_read','database_read','database_write','api_keys_read'] where id = $write_id"
v1 "$write_token" "$more_rights" | grep -q 'permission denied' || fail "a token could change Socket's own records"
docker exec default-db psql -U supabase_admin -qtAc "$more_rights" >/dev/null
# It is refused from now on, everywhere: its row is no longer what Studio wrote
code=$(opens_other "$write_token")
[ "$code" = 401 ] || fail "a token that was given more rights in the database answered $code, expected 401"
forged=sbp_$(python3 -c 'import secrets; print(secrets.token_hex(20))')
hash=$(printf %s "$forged" | sha256sum | cut -d' ' -f1)
docker exec default-db psql -U supabase_admin -qtAc \
  "insert into _socket_metadata.personal_access_tokens (name, token_alias, token_hash, scope) values ('forged', 'forged', '$hash', 'all')" >/dev/null
code=$(opens_other "$forged")
[ "$code" = 401 ] || fail "a token written into the database answered $code, expected 401"
docker exec default-db psql -U supabase_admin -qtAc "delete from _socket_metadata.personal_access_tokens where name = 'forged'" >/dev/null
echo "a token changed or added in the database is refused"

for made in "$made_read" "$made_write"; do
  studio DELETE "/api/platform/profile/access-tokens/$(json 'd["id"]' <<<"$made")" >/dev/null
done
