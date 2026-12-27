#!/usr/bin/env bash
# Checks that the services that ask for no key (the table service, image resizing, redis)
# give no answer to a container outside the internal network, by name or by any address.
#
#   tests/stack/internal-only.sh <container>     a database container, which has bash
#
# It only opens connections. check.sh and update.sh run it.
set -euo pipefail

from=${1:?the container to connect from}
fail() { echo "FAILED: $*" >&2; exit 1; }
opens() { docker exec "$from" timeout 4 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; }

networks=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$from")
case " $networks " in *" default-internal "*) fail "$from is on default-internal" ;; esac
# The way of asking works: a service that is meant to be reached answers
opens default-kong 8000 || fail "$from cannot reach the gateway, so this check proves nothing"

for service in "meta 8080" "imgproxy 5001" "redis 6379" "kong 8002" "kong 8100"; do
  read -r name port <<<"$service"
  addresses=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "default-$name")
  [ -n "${addresses// /}" ] || fail "default-$name has no address"
  for host in "$name" "default-$name" "$name-internal" $addresses; do
    if opens "$host" "$port"; then fail "$from reaches $name at $host:$port"; fi
  done
done
echo "$from gets no connection to the table service, image resizing, redis or the gateway's inner ports"
