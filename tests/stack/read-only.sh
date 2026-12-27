#!/usr/bin/env bash
# What a login that may only read can find in the databases of a running stack: no key and no
# password of the server or of any project. Reads every table, view and setting it can.
#
#   SOCKET_STACK_CHECK=throwaway tests/stack/read-only.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
[ "${SOCKET_STACK_CHECK:-}" = throwaway ] || { echo "Set SOCKET_STACK_CHECK=throwaway"; exit 1; }
fail() { echo "FAILED: $*" >&2; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT

# Every secret of every container, by the name of its setting
docker ps --format '{{.Names}}' | grep -E '^(default|socket)-' | while read -r name; do
  docker inspect "$name" --format '{{range .Config.Env}}{{println .}}{{end}}'
done | python3 -c '
import re, sys
found = set()
for line in sys.stdin:
    name, _, value = line.rstrip("\n").partition("=")
    if re.search(r"SECRET|PASSWORD|TOKEN|_KEY$|ENC_KEY|PRIVATE", name) and not value.startswith("/") and len(value) >= 16:
        # Anon keys are public: every app carries one
        if "ANON" not in name and value not in ("subabaserealtime",):
            found.add(value)
print("\n".join(sorted(found)))' >"$work/secrets"
[ "$(wc -l <"$work/secrets")" -ge 4 ] || fail "the secrets of the containers were not found"

read_all() { # <container>
  local password
  password=$(docker inspect "$1" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^POSTGRES_PASSWORD=//p')
  docker exec -i -e PGPASSWORD="$password" "$1" psql -h 127.0.0.1 -U supabase_read_only_user -d postgres -X -q -At <<'SQL' 2>"$work/errors"
select format('select %L || t::text from %s t;', c.oid::regclass || ': ', c.oid::regclass)
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r', 'p', 'v', 'm', 'f') and n.nspname !~ '^pg_(toast|temp)' and c.relname <> 'pg_stat_statements'
\gexec
select 'setting ' || name || ': ' || setting from pg_settings;
select 'app.settings: ' || coalesce(current_setting('app.settings.jwt_secret', true), '');
SQL
}

for db in $(docker ps --format '{{.Names}}' | grep -E '^(default|socket-[a-z0-9]+)-db$'); do
  read_all "$db" >"$work/all" || true
  lines=$(wc -l <"$work/all")
  [ "$lines" -gt 1000 ] || fail "$db: only $lines lines could be read, so this says nothing: $(head -3 "$work/errors")"
  if grep -F -f "$work/secrets" "$work/all" >"$work/hits"; then
    fail "$db shows a secret in: $(cut -d: -f1 "$work/hits" | sort | uniq -c | head)"
  fi
  echo "$db: $lines lines read, no key or password among them"
done

# Realtime keeps its own settings in the first database, encrypted. Its usual key is public.
stored=$(docker exec default-db psql -U supabase_admin -d postgres -Atc "select jwt_secret from _realtime.tenants limit 1")
[ -n "$stored" ] || fail "Realtime has no settings"
opened=$(printf '%s' "$stored" | base64 -d 2>/dev/null |
  openssl enc -d -aes-128-ecb -K "$(printf subabaserealtime | od -An -tx1 | tr -d ' \n')" 2>/dev/null | tr -d '\0' || true)
# With the wrong key, random bytes come out. An empty line among them would match anything in grep.
while IFS= read -r secret; do
  [ -z "$secret" ] || [[ $opened != *"$secret"* ]] || fail "Realtime's settings open with its public key"
done <"$work/secrets"
echo "Realtime's settings open only with this server's own key"
