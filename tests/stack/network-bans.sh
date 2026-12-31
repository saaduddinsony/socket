#!/usr/bin/env bash
# Network bans, proven end to end against the running gateway, on both the first (default) project
# and a second project of its own. From the database container, which sits on a trusted private
# network, it sends the X-Forwarded-For a real proxy would:
#
#   - the banned address gets 403 on every public path, another address gets through;
#   - an IPv4 client arriving as ::ffff:a.b.c.d is caught too;
#   - a forged left-hand X-Forwarded-For entry is not believed (only the right-most is);
#   - unbanning restores access;
#   - the ban survives a gateway redeploy;
#   - a request from an untrusted source carrying the header is not believed.
#
#   tests/stack/network-bans.sh     in the folder with docker-compose.yml and .env
#
# It bans TEST-NET addresses, makes a throwaway second project, and restores the gateway's
# trusted-proxy setting at the end. For a throwaway install only. NEVER run on real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

base=${SOCKET_URL:-http://localhost:8000}
work=$(mktemp -d)
jar=$work/jar
ref2=
trusted_added=
trap 'cleanup' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
fail() { echo "FAILED: $*" >&2; exit 1; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
studio() {
  local method=$1 path=$2 body=${3:-}
  curl -sS -m 250 -b "$jar" -c "$jar" -X "$method" -w '\n%{http_code}' \
    ${body:+-H 'Content-Type: application/json' -d "$body"} "$base$path"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
anon=$(env_value ANON_KEY)

BAN=203.0.113.5
OK=198.51.100.9

cleanup() {
  if [ -n "$trusted_added" ]; then
    sed -i '/^SOCKET_TRUSTED_IPS=/d' .env
    docker compose up -d kong >/dev/null 2>&1 || true
  fi
  studio DELETE /api/platform/projects/default/network-bans "{\"ips\":[\"$BAN\"]}" >/dev/null 2>&1 || true
  [ -n "$ref2" ] && studio DELETE "/api/platform/projects/$ref2" >/dev/null 2>&1 || true
  rm -rf "$work"
}

# A GET to the gateway from the database container (a trusted private source), carrying the
# X-Forwarded-For the real proxy would set. Prints the HTTP status code.
req() {
  local xff=$1 path=$2 code
  code=$(docker exec default-db bash -c '
    exec 3<>/dev/tcp/default-kong/8000 || exit 9
    printf "GET %s HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: %s\r\napikey: %s\r\nConnection: close\r\n\r\n" "$1" "$2" "$3" >&3
    head -n 1 <&3
  ' _ "$path" "$xff" "$anon" 2>/dev/null | awk '{print $2}')
  echo "${code:-000}"
}

wait_rest() { # ref-prefix  want(banned|free)
  local prefix=$1 want=$2
  for _ in $(seq 40); do
    local code; code=$(req "$BAN" "$prefix/rest/v1/")
    [ "$want" = banned ] && [ "$code" = 403 ] && return 0
    [ "$want" = free ] && [ "$code" != 403 ] && [ "$code" != 000 ] && return 0
    sleep 1
  done
  fail "gateway did not reach '$want' for $prefix/rest/v1/ (last $(req "$BAN" "$prefix/rest/v1/"))"
}

login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
[ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ] || fail "sign-in failed"

# A throwaway second project, so bans are proven on a project whose routes the provisioner builds,
# not only on the first project whose routes are in the base file.
answer=$(studio POST /api/platform/projects '{"name":"Network bans check","organization_slug":"default-org-slug"}')
if [ "$(status_of "$answer")" = 201 ]; then
  ref2=$(body_of "$answer" | json "d['ref']")
  for _ in $(seq 90); do
    state=$(body_of "$(studio GET /api/platform/projects)" | json "next((p['status'] for p in d if p['ref']=='$ref2'),'')" 2>/dev/null || echo '')
    [ "$state" = ACTIVE_HEALTHY ] && break
    sleep 3
  done
  [ "$state" = ACTIVE_HEALTHY ] || { echo "second project did not come up; testing the default project only"; ref2=; }
else
  echo "could not create a second project ($(status_of "$answer")); testing the default project only"
fi

# Diagnosis: dump the live gateway config so we can see exactly what is applied to a request when
# a single ban turns every client away. Kong's admin API answers on 127.0.0.1:8001 inside the
# gateway container; the provisioner pushes config the same way.
diag() {
  echo "   [diag] live gateway plugins that could deny a request:"
  local raw
  raw=$(docker exec default-kong wget -qO- 'http://127.0.0.1:8001/plugins?size=1000' 2>/dev/null) || {
    echo "   [diag] kong admin unreachable"; return 0; }
  local svcs rts cons acls
  svcs=$(docker exec default-kong wget -qO- 'http://127.0.0.1:8001/services?size=1000' 2>/dev/null || echo '{}')
  rts=$(docker exec default-kong wget -qO- 'http://127.0.0.1:8001/routes?size=1000' 2>/dev/null || echo '{}')
  cons=$(docker exec default-kong wget -qO- 'http://127.0.0.1:8001/consumers?size=1000' 2>/dev/null || echo '{}')
  acls=$(docker exec default-kong wget -qO- 'http://127.0.0.1:8001/acls?size=1000' 2>/dev/null || echo '{}')
  PLUGINS="$raw" SVCS="$svcs" RTS="$rts" CONS="$cons" ACLS="$acls" python3 - <<'PY' || echo "   [diag] could not parse admin output"
import json, os
pl = json.loads(os.environ["PLUGINS"]).get("data", [])
sv = {s["id"]: s.get("name") for s in json.loads(os.environ["SVCS"]).get("data", [])}
rt = {r["id"]: (r.get("name") or r.get("paths")) for r in json.loads(os.environ["RTS"]).get("data", [])}
cons = {c["id"]: c.get("username") for c in json.loads(os.environ["CONS"]).get("data", [])}
acls = json.loads(os.environ["ACLS"]).get("data", [])
for p in pl:
    if p.get("name") not in ("ip-restriction", "pre-function"):
        continue
    svc = sv.get((p.get("service") or {}).get("id"), (p.get("service") or {}).get("id"))
    route = rt.get((p.get("route") or {}).get("id"), (p.get("route") or {}).get("id"))
    cfg = p.get("config", {})
    extra = cfg.get("deny") if p["name"] == "ip-restriction" else f"access blocks={len(cfg.get('access') or [])}"
    scope = "GLOBAL" if not svc and not route else f"service={svc} route={route}"
    print(f"   [diag] {p['name']} {scope} {extra}")
# Every plugin attached to the rest services, so we can see whether key-auth/acl survived the push
for p in pl:
    svc = sv.get((p.get("service") or {}).get("id"))
    if svc in ("rest-v1", "rest-v1-root"):
        print(f"   [diag] {svc} has plugin: {p.get('name')}")
# Consumers and their ACL groups: a dropped anon group would 403 every authenticated request
print(f"   [diag] consumers: {sorted(v for v in cons.values() if v)}")
for a in acls:
    print(f"   [diag] acl: {cons.get((a.get('consumer') or {}).get('id'), '?')} -> {a.get('group')}")
PY

  # The address the gateway resolved for recent /rest/v1/ requests (its access log goes to stdout),
  # so we can see whether the allowed client arrives as the address we expect.
  echo "   [diag] gateway access-log lines for /rest/v1/ (resolved client address first):"
  docker logs default-kong 2>&1 | grep -F '/rest/v1/' | tail -4 | sed 's/^/   [diag] /' || true

  # The decisive test: build the exact deny list in this gateway's own ipmatcher and ask it to match
  # a few addresses. If the allowed address matches, or adding the IPv4-mapped form flips the result,
  # the mapped entry is corrupting the matcher rather than the real-ip resolution being at fault.
  echo "   [diag] ipmatcher check inside the gateway (with and without the IPv4-mapped entry):"
  local resty=resty
  docker exec default-kong sh -c 'command -v resty' >/dev/null 2>&1 || resty=/usr/local/openresty/bin/resty
  docker exec default-kong "$resty" -e '
    local ok, ipm = pcall(require, "resty.ipmatcher")
    if not ok then print("   [diag] ipmatcher not loadable: "..tostring(ipm)); os.exit(0) end
    local function probe(label, list)
      local m, err = ipm.new(list)
      if not m then print("   [diag] "..label.." new() error: "..tostring(err)); return end
      for _, ip in ipairs({"198.51.100.9", "203.0.113.5", "10.0.0.1"}) do
        local r, e = m:match(ip)
        print("   [diag] "..label.." match("..ip..") = "..tostring(r)..(e and (" err="..tostring(e)) or ""))
      end
    end
    probe("v4+mapped", {"203.0.113.5", "::ffff:cb00:7105/128"})
    probe("v4-only  ", {"203.0.113.5"})
  ' 2>&1 | grep '\[diag\]' || echo "   [diag] could not run ipmatcher probe"
}

# The ban-and-check suite for one project: ref is what the ban API names, prefix is its path root.
suite() {
  local ref=$1 prefix=$2
  echo "== project $ref: ban $BAN"
  [ "$(status_of "$(studio POST /api/platform/projects/$ref/network-bans "{\"ip\":\"$BAN\"}")")" = 201 ] ||
    fail "adding the ban on $ref failed"
  wait_rest "$prefix" banned
  diag

  for path in /rest/v1/ /auth/v1/settings /storage/v1/bucket /graphql/v1 /realtime/v1/; do
    local allowed banned
    allowed=$(req "$OK" "$prefix$path")
    banned=$(req "$BAN" "$prefix$path")
    [ "$allowed" = 404 ] && { echo "   $prefix$path: no route, skipped"; continue; }
    [ "$banned" = 403 ] || fail "$prefix$path let the banned address through ($banned)"
    [ "$allowed" != 403 ] || { diag; fail "$prefix$path blocked $OK ($allowed)"; }
    echo "   $prefix$path: banned 403, allowed $allowed"
  done

  # An IPv4 client arriving in its IPv4-mapped form is caught too.
  local mapped; mapped=$(req "::ffff:$BAN" "$prefix/rest/v1/")
  [ "$mapped" = 403 ] || fail "$prefix: a ::ffff client was not caught ($mapped)"
  echo "   ::ffff:$BAN also blocked"

  echo "== project $ref: unban restores access"
  [ "$(status_of "$(studio DELETE /api/platform/projects/$ref/network-bans "{\"ips\":[\"$BAN\"]}")")" = 200 ] ||
    fail "removing the ban on $ref failed"
  wait_rest "$prefix" free
}

suite default ""
[ -n "$ref2" ] && suite "$ref2" "/projects/$ref2"

echo "== trust model (on the default project)"
studio POST /api/platform/projects/default/network-bans "{\"ip\":\"$BAN\"}" >/dev/null
wait_rest "" banned

# Only the right-most X-Forwarded-For entry (the one the proxy set) is believed.
left=$(req "$BAN, $OK" /rest/v1/)
[ "$left" != 403 ] || fail "a left-hand banned entry was believed ($left)"
right=$(req "$OK, $BAN" /rest/v1/)
[ "$right" = 403 ] || fail "a right-hand banned entry was not believed ($right)"
echo "   left-hand banned ignored ($left), right-hand banned blocked ($right)"

# The ban holds through a bare gateway restart with no dashboard action: the first project's
# routes come back from the base file the moment the gateway starts, and its bans come back with
# them (baked into the start config from kong.env). The banned address must never get through,
# not even in the seconds before the helper's next push.
docker compose restart kong >/dev/null
leaked='' back=''
for _ in $(seq 60); do
  case "$(req "$BAN" /rest/v1/)" in 2*) leaked=yes; break;; esac
  case "$(req "$OK" /rest/v1/)" in 000 | 403 | 502 | 503) ;; *) back=yes;; esac
  sleep 1
done
[ -z "$leaked" ] || fail "a banned address got through during or after the gateway restart"
[ -n "$back" ] || fail "the first project did not come back after the restart"
echo "   banned never got through the restart; first project back on its own"

# A second project's routes also come back on their own, with nobody touching the dashboard.
if [ -n "$ref2" ]; then
  recovered=''
  for _ in $(seq 40); do
    case "$(req "$OK" "/projects/$ref2/rest/v1/")" in 000 | 404 | 502 | 503) ;; *) recovered=yes; break;; esac
    sleep 1
  done
  [ -n "$recovered" ] || fail "a second project did not recover on its own after the restart"
  echo "   second project recovered without any dashboard action"
fi

# A forged header from an untrusted source is not believed.
echo 'SOCKET_TRUSTED_IPS=10.255.255.255/32' >>.env
trusted_added=1
docker compose up -d kong >/dev/null
for _ in $(seq 60); do curl -sS -m 5 -o /dev/null "$base/rest/v1/" 2>/dev/null && break; sleep 1; done
studio DELETE /api/platform/projects/default/network-bans '{"ips":["198.51.100.250"]}' >/dev/null
code=000
for _ in $(seq 30); do code=$(req "$BAN" /rest/v1/); [ "$code" != 000 ] && break; sleep 1; done
[ "$code" != 403 ] || fail "a forged header from an untrusted source was believed ($code)"
echo "   untrusted source's header ignored ($code)"

echo "network bans: enforced on the first project and a second one, header trusted only from the proxy, kept over a redeploy"
